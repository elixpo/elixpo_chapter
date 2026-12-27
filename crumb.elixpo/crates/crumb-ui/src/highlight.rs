//! Light syntax highlighting for fenced code blocks in agent answers.
//!
//! A small built-in tokenizer, not a grammar engine: it knows each
//! language's keywords, literals, comments and strings, which is what makes
//! code readable at a glance, and costs no dependency. It only adds SGR
//! colour codes around the text it is given, so column widths and wrapping
//! never change. Unknown languages, and every mode without colour, pass the
//! text through untouched.
//!
//! The renderer wraps a code line before colouring it, so the highlighter
//! works on one wrapped chunk at a time and carries its state (an open
//! string or comment) from chunk to chunk and from line to line.

use crate::{active_theme, theme};

/// What a token is, which decides its colour.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Role {
    Keyword,
    Literal,
    String,
    Comment,
    Number,
    Type,
    Key,
    Variable,
}

impl Role {
    /// Colours from the same small palette as the rest of the UI.
    fn sgr(self) -> &'static str {
        active_theme().code(match self {
            Self::Keyword => theme::Role::CodeKeyword,
            Self::Literal | Self::Number => theme::Role::CodeLiteral,
            Self::String => theme::Role::CodeString,
            Self::Comment => theme::Role::Muted,
            Self::Type | Self::Variable => theme::Role::Code,
            Self::Key => theme::Role::CodeKey,
        })
    }
}

/// A language-specific tokenizer rule beyond names, strings and comments.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Quirk {
    /// Capitalised names are types.
    CapitalisedTypes,
    /// `'a` is a lifetime unless it closes like a character literal.
    RustLifetimes,
    /// `$NAME`, `${NAME}` and `$1` are variables.
    ShellVariables,
    /// `#include` and friends at the start of a line are directives.
    Preprocessor,
}

/// What the tokenizer needs to know about one language.
#[derive(Debug)]
struct Language {
    keywords: &'static [&'static str],
    literals: &'static [&'static str],
    line_comments: &'static [&'static str],
    block_comment: Option<(&'static str, &'static str)>,
    /// String delimiters, longest first, and whether such a string may run
    /// on past the end of its line.
    strings: &'static [(&'static str, bool)],
    /// Characters besides letters, digits and `_` allowed inside names.
    name_extra: &'static [char],
    /// A name followed by this character is a key (`:` in YAML, `=` in TOML).
    key_before: Option<char>,
    /// Extra tokenizer rules this language needs.
    quirks: &'static [Quirk],
}

impl Language {
    fn has(&self, quirk: Quirk) -> bool {
        self.quirks.contains(&quirk)
    }
}

const NO_LANGUAGE: Language = Language {
    keywords: &[],
    literals: &[],
    line_comments: &[],
    block_comment: None,
    strings: &[],
    name_extra: &[],
    key_before: None,
    quirks: &[],
};

const C_STRINGS: &[(&str, bool)] = &[("\"", false), ("'", false)];

const RUST: Language = Language {
    keywords: &[
        "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
        "extern", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut",
        "pub", "ref", "return", "self", "Self", "static", "struct", "super", "trait", "type",
        "unsafe", "use", "where", "while",
    ],
    literals: &["true", "false", "None", "Some", "Ok", "Err"],
    line_comments: &["//"],
    block_comment: Some(("/*", "*/")),
    // A quote that does not open a lifetime opens a character literal.
    strings: &[("\"", true), ("'", false)],
    quirks: &[Quirk::CapitalisedTypes, Quirk::RustLifetimes],
    ..NO_LANGUAGE
};

const PYTHON: Language = Language {
    keywords: &[
        "and", "as", "assert", "async", "await", "break", "case", "class", "continue", "def",
        "del", "elif", "else", "except", "finally", "for", "from", "global", "if", "import", "in",
        "is", "lambda", "match", "nonlocal", "not", "or", "pass", "raise", "return", "try",
        "while", "with", "yield",
    ],
    literals: &["True", "False", "None", "self"],
    line_comments: &["#"],
    strings: &[("\"\"\"", true), ("'''", true), ("\"", false), ("'", false)],
    ..NO_LANGUAGE
};

const JAVASCRIPT: Language = Language {
    keywords: &[
        "async",
        "await",
        "break",
        "case",
        "catch",
        "class",
        "const",
        "continue",
        "debugger",
        "default",
        "delete",
        "do",
        "else",
        "export",
        "extends",
        "finally",
        "for",
        "function",
        "if",
        "import",
        "in",
        "instanceof",
        "let",
        "new",
        "of",
        "return",
        "static",
        "super",
        "switch",
        "this",
        "throw",
        "try",
        "typeof",
        "var",
        "void",
        "while",
        "with",
        "yield",
    ],
    literals: &["true", "false", "null", "undefined", "NaN"],
    line_comments: &["//"],
    block_comment: Some(("/*", "*/")),
    strings: &[("`", true), ("\"", false), ("'", false)],
    ..NO_LANGUAGE
};

const TYPESCRIPT: Language = Language {
    keywords: &[
        "abstract",
        "as",
        "async",
        "await",
        "break",
        "case",
        "catch",
        "class",
        "const",
        "continue",
        "declare",
        "default",
        "delete",
        "do",
        "else",
        "enum",
        "export",
        "extends",
        "finally",
        "for",
        "function",
        "if",
        "implements",
        "import",
        "in",
        "instanceof",
        "interface",
        "keyof",
        "let",
        "namespace",
        "new",
        "of",
        "private",
        "protected",
        "public",
        "readonly",
        "return",
        "static",
        "super",
        "switch",
        "this",
        "throw",
        "try",
        "type",
        "typeof",
        "var",
        "void",
        "while",
        "yield",
    ],
    quirks: &[Quirk::CapitalisedTypes],
    ..JAVASCRIPT
};

const SHELL: Language = Language {
    keywords: &[
        "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if",
        "in", "local", "readonly", "return", "then", "until", "unset", "while",
    ],
    literals: &["true", "false"],
    line_comments: &["#"],
    strings: &[("\"", true), ("'", true)],
    name_extra: &['-'],
    quirks: &[Quirk::ShellVariables],
    ..NO_LANGUAGE
};

const JSON: Language = Language {
    literals: &["true", "false", "null"],
    line_comments: &["//"],
    strings: &[("\"", false)],
    ..NO_LANGUAGE
};

const TOML: Language = Language {
    literals: &["true", "false"],
    line_comments: &["#"],
    strings: &[("\"\"\"", true), ("'''", true), ("\"", false), ("'", false)],
    name_extra: &['-', '.'],
    key_before: Some('='),
    ..NO_LANGUAGE
};

const YAML: Language = Language {
    literals: &["true", "false", "null", "yes", "no", "on", "off", "~"],
    line_comments: &["#"],
    strings: &[("\"", false), ("'", false)],
    name_extra: &['-', '.'],
    key_before: Some(':'),
    ..NO_LANGUAGE
};

const GO: Language = Language {
    keywords: &[
        "break",
        "case",
        "chan",
        "const",
        "continue",
        "default",
        "defer",
        "else",
        "fallthrough",
        "for",
        "func",
        "go",
        "goto",
        "if",
        "import",
        "interface",
        "map",
        "package",
        "range",
        "return",
        "select",
        "struct",
        "switch",
        "type",
        "var",
    ],
    literals: &["true", "false", "nil", "iota"],
    line_comments: &["//"],
    block_comment: Some(("/*", "*/")),
    strings: &[("`", true), ("\"", false), ("'", false)],
    quirks: &[Quirk::CapitalisedTypes],
    ..NO_LANGUAGE
};

const C: Language = Language {
    keywords: &[
        "auto",
        "bool",
        "break",
        "case",
        "char",
        "class",
        "const",
        "continue",
        "default",
        "delete",
        "do",
        "double",
        "else",
        "enum",
        "extern",
        "float",
        "for",
        "goto",
        "if",
        "inline",
        "int",
        "long",
        "namespace",
        "new",
        "override",
        "private",
        "protected",
        "public",
        "register",
        "restrict",
        "return",
        "short",
        "signed",
        "sizeof",
        "static",
        "struct",
        "switch",
        "template",
        "this",
        "typedef",
        "typename",
        "union",
        "unsigned",
        "using",
        "virtual",
        "void",
        "volatile",
        "while",
    ],
    literals: &["true", "false", "NULL", "nullptr"],
    line_comments: &["//"],
    block_comment: Some(("/*", "*/")),
    strings: C_STRINGS,
    quirks: &[Quirk::Preprocessor],
    ..NO_LANGUAGE
};

/// The language for a fence's info string, such as `rust` or `ts title=x`.
fn language(info: &str) -> Option<&'static Language> {
    let name = info.split_whitespace().next()?.to_ascii_lowercase();
    Some(match name.as_str() {
        "rust" | "rs" => &RUST,
        "python" | "py" | "python3" => &PYTHON,
        "javascript" | "js" | "jsx" | "mjs" | "cjs" => &JAVASCRIPT,
        "typescript" | "ts" | "tsx" => &TYPESCRIPT,
        "sh" | "bash" | "zsh" | "shell" | "console" => &SHELL,
        "json" | "jsonc" | "json5" => &JSON,
        "toml" => &TOML,
        "yaml" | "yml" => &YAML,
        "go" | "golang" => &GO,
        "c" | "h" | "cpp" | "c++" | "cc" | "cxx" | "hpp" => &C,
        _ => return None,
    })
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
enum State {
    #[default]
    Code,
    LineComment,
    BlockComment,
    Str {
        close: &'static str,
        multiline: bool,
    },
}

/// Highlights one code block, chunk by chunk.
#[derive(Clone, Debug, Default)]
pub(crate) struct Highlighter {
    language: Option<&'static Language>,
    state: State,
}

impl Highlighter {
    /// A highlighter for a fence's info string; unknown languages pass text
    /// through.
    pub(crate) fn new(info: &str) -> Self {
        Self {
            language: language(info),
            state: State::Code,
        }
    }

    /// Colours one wrapped chunk of a code line, continuing from the chunk
    /// before it.
    pub(crate) fn chunk(&mut self, text: &str) -> String {
        let Some(language) = self.language else {
            return text.to_owned();
        };
        let characters = text.chars().collect::<Vec<_>>();
        let mut output = String::with_capacity(text.len() + 16);
        let mut start = 0;
        while start < characters.len() {
            let (end, role) = self.next_token(language, &characters, start);
            let end = end.clamp(start + 1, characters.len());
            push(&mut output, &characters[start..end], role);
            start = end;
        }
        output
    }

    /// Ends a source line: line comments and single-line strings close.
    pub(crate) fn end_line(&mut self) {
        if matches!(
            self.state,
            State::LineComment
                | State::Str {
                    multiline: false,
                    ..
                }
        ) {
            self.state = State::Code;
        }
    }

    fn next_token(
        &mut self,
        language: &Language,
        characters: &[char],
        start: usize,
    ) -> (usize, Option<Role>) {
        match self.state {
            State::LineComment => (characters.len(), Some(Role::Comment)),
            State::BlockComment => {
                let close = language.block_comment.map_or("*/", |(_, close)| close);
                let end = find(characters, start, close).map_or(characters.len(), |at| {
                    self.state = State::Code;
                    at + close.chars().count()
                });
                (end, Some(Role::Comment))
            }
            State::Str { close, .. } => (
                self.string_end(characters, start, close),
                Some(Role::String),
            ),
            State::Code => self.code_token(language, characters, start),
        }
    }

    fn string_end(&mut self, characters: &[char], start: usize, close: &str) -> usize {
        let mut index = start;
        while index < characters.len() {
            if characters[index] == '\\' {
                index += 2;
                continue;
            }
            if starts_with(characters, index, close) {
                self.state = State::Code;
                return index + close.chars().count();
            }
            index += 1;
        }
        characters.len()
    }

    fn code_token(
        &mut self,
        language: &Language,
        characters: &[char],
        start: usize,
    ) -> (usize, Option<Role>) {
        let character = characters[start];
        let after_space = start == 0 || characters[start - 1].is_whitespace();
        if language
            .line_comments
            .iter()
            .any(|marker| starts_with(characters, start, marker) && (*marker != "#" || after_space))
        {
            self.state = State::LineComment;
            return (characters.len(), Some(Role::Comment));
        }
        if let Some((open, _)) = language.block_comment
            && starts_with(characters, start, open)
        {
            self.state = State::BlockComment;
            return (start + open.chars().count(), Some(Role::Comment));
        }
        if language.has(Quirk::RustLifetimes)
            && character == '\''
            && !is_char_literal(characters, start)
        {
            return (name_end(language, characters, start + 1), Some(Role::Type));
        }
        if let Some(&(open, multiline)) = language
            .strings
            .iter()
            .find(|(open, _)| starts_with(characters, start, open))
        {
            self.state = State::Str {
                close: open,
                multiline,
            };
            return (start + open.chars().count(), Some(Role::String));
        }
        if language.has(Quirk::ShellVariables) && character == '$' {
            return (variable_end(characters, start), Some(Role::Variable));
        }
        if language.has(Quirk::Preprocessor)
            && character == '#'
            && characters[..start].iter().all(|c| c.is_whitespace())
        {
            return (
                name_end(language, characters, start + 1),
                Some(Role::Keyword),
            );
        }
        let follows_name = start > 0 && is_name_char(language, characters[start - 1]);
        if character.is_ascii_digit() && !follows_name {
            let end = scan(characters, start, |c| {
                c.is_ascii_alphanumeric() || matches!(c, '_' | '.')
            });
            return (end, Some(Role::Number));
        }
        if (character.is_alphabetic() || character == '_' || character == '~') && !follows_name {
            let end = name_end(language, characters, start);
            let word = characters[start..end].iter().collect::<String>();
            return (end, classify(language, &word, characters, end));
        }
        (start + 1, None)
    }
}

fn classify(language: &Language, word: &str, characters: &[char], end: usize) -> Option<Role> {
    if language.keywords.contains(&word) {
        return Some(Role::Keyword);
    }
    if language.literals.contains(&word) {
        return Some(Role::Literal);
    }
    if let Some(key) = language.key_before
        && characters[end..].iter().find(|c| !c.is_whitespace()) == Some(&key)
    {
        return Some(Role::Key);
    }
    (language.has(Quirk::CapitalisedTypes) && word.starts_with(|c: char| c.is_ascii_uppercase()))
        .then_some(Role::Type)
}

/// `'x'`, `'\n'` and `'\u{1F600}'` are character literals; anything else
/// after a quote in Rust is a lifetime or label.
fn is_char_literal(characters: &[char], start: usize) -> bool {
    match characters.get(start + 1) {
        Some('\\') => true,
        Some(_) => characters.get(start + 2) == Some(&'\''),
        None => false,
    }
}

fn is_name_char(language: &Language, character: char) -> bool {
    character.is_alphanumeric() || character == '_' || language.name_extra.contains(&character)
}

fn name_end(language: &Language, characters: &[char], start: usize) -> usize {
    scan(characters, start, |c| is_name_char(language, c))
}

fn variable_end(characters: &[char], start: usize) -> usize {
    match characters.get(start + 1) {
        Some('{') => find(characters, start, "}").map_or(characters.len(), |at| at + 1),
        Some(c) if c.is_alphabetic() || *c == '_' => {
            scan(characters, start + 1, |c| c.is_alphanumeric() || c == '_')
        }
        Some(c) if c.is_ascii_digit() || matches!(c, '@' | '*' | '#' | '?' | '$' | '!' | '-') => {
            start + 2
        }
        _ => start + 1,
    }
}

fn scan(characters: &[char], start: usize, keep: impl Fn(char) -> bool) -> usize {
    characters[start.min(characters.len())..]
        .iter()
        .position(|c| !keep(*c))
        .map_or(characters.len(), |offset| start + offset)
}

fn starts_with(characters: &[char], start: usize, pattern: &str) -> bool {
    pattern
        .chars()
        .enumerate()
        .all(|(offset, expected)| characters.get(start + offset) == Some(&expected))
}

fn find(characters: &[char], start: usize, pattern: &str) -> Option<usize> {
    (start..characters.len()).find(|index| starts_with(characters, *index, pattern))
}

fn push(output: &mut String, text: &[char], role: Option<Role>) {
    match role {
        Some(role) => {
            output.push_str("\x1b[");
            output.push_str(role.sgr());
            output.push('m');
            output.extend(text);
            output.push_str(crate::RESET);
        }
        None => output.extend(text),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn paint(role: Role, text: &str) -> String {
        format!("\x1b[{}m{text}\x1b[0m", role.sgr())
    }

    fn strip(text: &str) -> String {
        let mut plain = String::new();
        let mut in_escape = false;
        for c in text.chars() {
            match (in_escape, c) {
                (false, '\x1b') => in_escape = true,
                (true, 'm') => in_escape = false,
                (true, _) => {}
                (false, c) => plain.push(c),
            }
        }
        plain
    }

    fn highlight(info: &str, lines: &[&str]) -> Vec<String> {
        let mut highlighter = Highlighter::new(info);
        lines
            .iter()
            .map(|line| {
                let out = highlighter.chunk(line);
                highlighter.end_line();
                out
            })
            .collect()
    }

    #[test]
    fn rust_keywords_strings_comments_and_lifetimes() {
        let [line] = highlight("rust", &["fn main<'a>() { let s = \"hi\"; } // done"])
            .try_into()
            .unwrap();
        assert!(line.starts_with(&paint(Role::Keyword, "fn")));
        assert!(line.contains(&paint(Role::Type, "'a")));
        assert!(line.contains(&paint(Role::Keyword, "let")));
        assert!(line.contains(&format!(
            "{}{}",
            paint(Role::String, "\""),
            paint(Role::String, "hi\"")
        )));
        assert!(line.ends_with(&paint(Role::Comment, "// done")));
        let [char_line] = highlight("rs", &["let c = 'x';"]).try_into().unwrap();
        assert!(char_line.contains(&paint(Role::String, "'")));
    }

    #[test]
    fn python_triple_quoted_strings_span_lines() {
        let lines = highlight("python", &["x = \"\"\"start", "middle", "end\"\"\" # note"]);
        assert_eq!(lines[1], paint(Role::String, "middle"));
        assert!(lines[2].starts_with(&paint(Role::String, "end\"\"\"")));
        assert!(lines[2].ends_with(&paint(Role::Comment, "# note")));
    }

    #[test]
    fn single_line_strings_close_at_the_end_of_the_line() {
        let lines = highlight("python", &["s = 'unterminated", "print(1)"]);
        assert!(lines[1].contains(&paint(Role::Number, "1")));
    }

    #[test]
    fn block_comments_span_lines() {
        let lines = highlight("c", &["/* one", "two */ int x;"]);
        assert_eq!(lines[1].matches("\x1b[2m").count(), 1);
        assert!(lines[1].starts_with(&paint(Role::Comment, "two */")));
        assert!(lines[1].contains(&paint(Role::Keyword, "int")));
    }

    #[test]
    fn shell_variables_and_hash_comments() {
        let [line] = highlight("bash", &["echo \"$HOME\" a#b ${X} # c"])
            .try_into()
            .unwrap();
        assert!(line.contains(&paint(Role::Variable, "${X}")));
        assert!(line.contains("a#b"));
        assert!(line.ends_with(&paint(Role::Comment, "# c")));
    }

    #[test]
    fn yaml_and_toml_keys() {
        let [yaml] = highlight("yml", &["  run-on: true"]).try_into().unwrap();
        assert!(yaml.contains(&paint(Role::Key, "run-on")));
        assert!(yaml.contains(&paint(Role::Literal, "true")));
        let [toml] = highlight("toml", &["edition = \"2024\""])
            .try_into()
            .unwrap();
        assert!(toml.starts_with(&paint(Role::Key, "edition")));
    }

    #[test]
    fn json_and_go_and_typescript() {
        let [json] = highlight("json", &["{\"a\": [1, null]}"])
            .try_into()
            .unwrap();
        assert!(json.contains(&paint(Role::Number, "1")));
        assert!(json.contains(&paint(Role::Literal, "null")));
        let [go] = highlight("go", &["func f() error { return nil }"])
            .try_into()
            .unwrap();
        assert!(go.starts_with(&paint(Role::Keyword, "func")));
        assert!(go.contains(&paint(Role::Literal, "nil")));
        let [ts] = highlight("tsx", &["interface Props { id: number }"])
            .try_into()
            .unwrap();
        assert!(ts.contains(&paint(Role::Type, "Props")));
    }

    #[test]
    fn c_preprocessor_directives() {
        let [line] = highlight("c", &["#include <stdio.h>"]).try_into().unwrap();
        assert!(line.starts_with(&paint(Role::Keyword, "#include")));
    }

    #[test]
    fn numbers_inside_names_are_not_numbers() {
        let [line] = highlight("rust", &["let v2 = x86;"]).try_into().unwrap();
        assert!(!line.contains(&paint(Role::Number, "2")));
        assert!(!line.contains(&paint(Role::Number, "86")));
    }

    #[test]
    fn unknown_languages_pass_through() {
        let lines = ["fn main() {}", "SELECT 1;"];
        assert_eq!(highlight("brainfuck", &lines), lines);
        assert_eq!(highlight("", &lines), lines);
    }

    #[test]
    fn colour_never_changes_the_text() {
        let samples = [
            (
                "rust",
                "impl<'a> Foo<'a> { fn x(&self) -> &'a str { \"q\\\"x\" } } /* c",
            ),
            ("python", "def f(x): return f'{x}' # é ✓"),
            ("bash", "for f in *.rs; do echo \"${f%.rs}\" $1; done"),
            ("ts", "const a = `t ${b}`; // x"),
        ];
        for (info, line) in samples {
            let [out] = highlight(info, &[line]).try_into().unwrap();
            assert_eq!(strip(&out), line, "{info}");
        }
    }

    #[test]
    fn chunks_continue_where_the_last_one_stopped() {
        let mut highlighter = Highlighter::new("rust");
        let first = highlighter.chunk("let s = \"a long");
        let second = highlighter.chunk("string\"; x");
        highlighter.end_line();
        assert!(first.ends_with(&paint(Role::String, "a long")));
        assert!(second.starts_with(&paint(Role::String, "string\"")));
    }
}
