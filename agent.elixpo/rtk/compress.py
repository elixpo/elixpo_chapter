"""rtk.compress — strip comments and collapse runs of blank lines before prompting."""

from __future__ import annotations

import io
import tokenize

_PYTHON_LANGUAGES = frozenset({"py", "python"})
_JS_TS_LANGUAGES = frozenset({"js", "javascript", "jsx", "ts", "typescript", "tsx", "mjs", "cjs", "mts", "cts"})
_REGEX_PREV_CHARS = frozenset("([{:;,=!&|?+-*%<>~^\n")
_REGEX_PREV_KEYWORDS = ("return", "case", "throw", "typeof", "void", "delete", "await", "yield")


def _finalize_lines(lines: list[str], drop_indices: set[int], trailing_newline: bool) -> str:
    collapsed: list[str] = []
    for idx, line in enumerate(lines):
        if idx in drop_indices and line.strip() == "":
            continue
        if line.strip() == "":
            if collapsed and collapsed[-1] != "":
                collapsed.append("")
            continue
        collapsed.append(line)

    while collapsed and collapsed[-1] == "":
        collapsed.pop()

    if not collapsed:
        return ""
    out = "\n".join(collapsed)
    return f"{out}\n" if trailing_newline else out


def _strip_python_comments(text: str) -> str:
    if not text:
        return text

    lines = text.splitlines()
    comment_tokens: list[tuple[int, int]] = []
    try:
        for tok in tokenize.generate_tokens(io.StringIO(text).readline):
            if tok.type == tokenize.COMMENT:
                comment_tokens.append((tok.start[0] - 1, tok.start[1]))
    except (tokenize.TokenError, IndentationError):
        return text

    drop_indices: set[int] = set()
    for row, col in comment_tokens:
        if 0 <= row < len(lines):
            before = lines[row][:col].rstrip()
            lines[row] = before
            if before.strip() == "":
                drop_indices.add(row)

    return _finalize_lines(lines, drop_indices, trailing_newline=text.endswith("\n"))


def _can_start_regex(emitted: list[str]) -> bool:
    idx = len(emitted) - 1
    while idx >= 0 and emitted[idx] in (" ", "\t", "\r"):
        idx -= 1
    if idx < 0:
        return True
    ch = emitted[idx]
    if ch in _REGEX_PREV_CHARS:
        return True
    if ch.isalnum() or ch == "_":
        word_end = idx + 1
        word_start = idx
        while word_start > 0 and (emitted[word_start - 1].isalnum() or emitted[word_start - 1] == "_"):
            word_start -= 1
        word = "".join(emitted[word_start:word_end])
        return word in _REGEX_PREV_KEYWORDS
    return False


def _strip_js_ts_comments(text: str) -> str:
    if not text:
        return text

    emitted: list[str] = []
    comment_touched_lines: set[int] = set()
    line_idx = 0
    i = 0
    n = len(text)
    state = "normal"

    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""

        if state == "normal":
            if ch == "/" and nxt == "/":
                comment_touched_lines.add(line_idx)
                # Remove horizontal whitespace directly preceding an inline comment
                while emitted and emitted[-1] in (" ", "\t"):
                    emitted.pop()
                i += 2
                while i < n and text[i] != "\n":
                    i += 1
                continue
            if ch == "/" and nxt == "*":
                comment_touched_lines.add(line_idx)
                had_space_before = not emitted or emitted[-1] in (" ", "\t", "\n")
                i += 2
                while i < n and not (text[i] == "*" and i + 1 < n and text[i + 1] == "/"):
                    if text[i] == "\n":
                        emitted.append("\n")
                        line_idx += 1
                        comment_touched_lines.add(line_idx)
                    i += 1
                if i + 1 < n:
                    i += 2
                after_ch = text[i] if i < n else ""
                if not had_space_before and (after_ch.isalnum() or after_ch == "_"):
                    emitted.append(" ")
                continue
            if ch == "'":
                state = "single"
            elif ch == '"':
                state = "double"
            elif ch == "`":
                state = "template"
            elif ch == "/" and _can_start_regex(emitted):
                state = "regex"

            emitted.append(ch)
            if ch == "\n":
                line_idx += 1
            i += 1
            continue

        # Inside single, double, template, or regex literal
        if ch == "\\" and i + 1 < n:
            emitted.append(ch)
            emitted.append(text[i + 1])
            if text[i + 1] == "\n":
                line_idx += 1
            i += 2
            continue

        if state == "single" and ch == "'":
            state = "normal"
        elif state == "double" and ch == '"':
            state = "normal"
        elif state == "template" and ch == "`":
            state = "normal"
        elif state == "regex":
            if ch == "/":
                state = "normal"
            elif ch == "\n":
                state = "normal"

        emitted.append(ch)
        if ch == "\n":
            line_idx += 1
        i += 1

    stripped = "".join(emitted)
    lines = stripped.splitlines()
    for idx in comment_touched_lines:
        if 0 <= idx < len(lines):
            lines[idx] = lines[idx].rstrip()

    return _finalize_lines(lines, comment_touched_lines, trailing_newline=text.endswith("\n"))


def compress_code(text: str, language: str) -> str:
    """Strip comments and collapse blank-line runs for supported languages."""
    lang = language.strip().lower()
    if lang in _PYTHON_LANGUAGES:
        return _strip_python_comments(text)
    if lang in _JS_TS_LANGUAGES:
        return _strip_js_ts_comments(text)
    return text
