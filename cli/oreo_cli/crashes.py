"""Parse and format /crash.log entries from the badge."""

from datetime import datetime, timedelta

_EPOCH_2000 = datetime(2000, 1, 1)


def last_frame(text):
    """Innermost `path:line` from a traceback, shortened to OS/app roots."""
    where = ""
    for line in text.split("\n"):
        line = line.strip()
        if not line.startswith('File "'):
            continue
        end = line.find('"', 6)
        if end < 0:
            continue
        path = line[6:end]
        rest = line[end + 1:]
        i = rest.find("line ")
        if i < 0:
            continue
        num = ""
        for ch in rest[i + 5:]:
            if "0" <= ch <= "9":
                num += ch
            else:
                break
        for root in ("apps/", "oreoOS/", "oreoWare/"):
            j = path.find(root)
            if j >= 0:
                path = path[j:]
                break
        where = path + ":" + num if num else path
    return where


def format_time(ticks):
    """Format badge local-clock seconds since 2000-01-01."""
    if ticks is None:
        return "trimmed"
    return (_EPOCH_2000 + timedelta(seconds=ticks)).strftime("%Y-%m-%d %H:%M:%S")


def _parse_header(line):
    """Parse '--- t=<secs> <context>' into (ticks_int_or_None, context)."""
    rest = line[len("--- t="):].strip()
    if not rest:
        return None, ""
    parts = rest.split(None, 1)
    try:
        ticks = int(parts[0])
    except ValueError:
        return None, rest
    ctx = parts[1] if len(parts) > 1 else ""
    return ticks, ctx


def _error_line(body):
    for line in reversed(body.splitlines()):
        s = line.strip()
        if s:
            return s
    return ""


def parse_crash_log(text):
    """Return crash entries newest-first as dicts: time, context, where, error, body."""
    if not text or not text.strip():
        return []

    chunks = []
    cur_header = None
    cur_lines = []

    for line in text.splitlines():
        if line.startswith("--- t="):
            if cur_header is not None or any(l.strip() for l in cur_lines):
                chunks.append((cur_header, "\n".join(cur_lines)))
            cur_header = line
            cur_lines = []
        else:
            cur_lines.append(line)

    if cur_header is not None or any(l.strip() for l in cur_lines):
        chunks.append((cur_header, "\n".join(cur_lines)))

    entries = []
    for header, body in chunks:
        if header is not None:
            ticks, ctx = _parse_header(header)
        else:
            ticks, ctx = None, "(trimmed)"
        entries.append({
            "time": format_time(ticks),
            "context": ctx,
            "where": last_frame(body),
            "error": _error_line(body),
            "body": body.strip(),
        })

    entries.reverse()
    return entries
