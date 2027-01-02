//! Colour palettes: every SGR code Crumb emits is defined here, by role.
//!
//! Each palette has one accent (magenta in the default) for Crumb's own
//! marks: the prompt `❯`, the answer `◆`, the spinner and headings. Green,
//! red and yellow only ever mean success, failure and attention, and
//! metadata is dim. The transcript's structure uses the basic 16 colours,
//! so it reads the same on terminals without 256 colours.

use std::sync::atomic::{AtomicU8, Ordering};

/// Ends every styled run.
pub const RESET: &str = "\x1b[0m";
/// The short reset some programs emit.
pub const BARE_RESET: &str = "\x1b[m";

/// What a piece of text means; a [`Theme`] decides how it looks.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Role {
    Plain,
    Strong,
    Muted,
    Placeholder,
    Selection,
    SessionBadge,
    Badge,
    Wordmark,
    InputCard,
    Prompt,
    Path,
    Accent,
    AccentStrong,
    Info,
    Link,
    Success,
    SuccessStrong,
    Warning,
    WarningStrong,
    Error,
    ErrorStrong,
    Secondary,
    Notice,
    DiffAdd,
    DiffRemove,
    DiffHunk,
    Code,
    CodeKeyword,
    CodeLiteral,
    CodeString,
    CodeKey,
    Spinner,
    SearchMatch,
    SearchCurrent,
    ComposerText,
    ComposerFolder,
    ComposerChip,
    ComposerChipAlert,
    ComposerHint,
    MenuText,
    MenuSelected,
    MenuDescription,
    MenuMatch,
    MenuSelectedMatch,
    ArtGray,
    ArtOutline,
    ArtBody,
    ArtLight,
    ArtMid,
    ArtShadow,
    ArtEye,
    ArtBlushLight,
    ArtBlush,
    ArtBlushDeep,
    ArtPink,
}

/// A selectable colour palette.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Theme {
    #[default]
    Default,
    Dim,
    HighContrast,
    ColourBlind,
}

impl Theme {
    pub const ALL: [Self; 4] = [
        Self::Default,
        Self::Dim,
        Self::HighContrast,
        Self::ColourBlind,
    ];

    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Dim => "dim",
            Self::HighContrast => "high-contrast",
            Self::ColourBlind => "colour-blind",
        }
    }

    #[must_use]
    pub const fn description(self) -> &'static str {
        match self {
            Self::Default => "Crumb's standard colours",
            Self::Dim => "softer colours without bold",
            Self::HighContrast => "no grey or faint text",
            Self::ColourBlind => "blue and orange instead of green and red",
        }
    }

    /// Reads a theme name, ignoring case and accepting `color-blind`.
    #[must_use]
    pub fn parse(name: &str) -> Option<Self> {
        let name = name.trim().to_ascii_lowercase().replace("color", "colour");
        Self::ALL.into_iter().find(|theme| theme.name() == name)
    }

    /// The SGR parameters for `role`.
    #[must_use]
    pub const fn code(self, role: Role) -> &'static str {
        match self {
            Self::Default => default_code(role),
            Self::Dim => dim_code(role),
            Self::HighContrast => high_contrast_code(role),
            Self::ColourBlind => colour_blind_code(role),
        }
    }

    /// `text` styled for `role`.
    #[must_use]
    pub fn paint(self, text: &str, role: Role) -> String {
        format!("{}{text}{RESET}", self.start(role))
    }

    /// The escape sequence that starts `role`.
    #[must_use]
    pub fn start(self, role: Role) -> String {
        format!("\x1b[{}m", self.code(role))
    }

    /// Resets, then starts `role`, as one sequence.
    pub(crate) fn resume(self, role: Role) -> String {
        format!("\x1b[0;{}m", self.code(role))
    }
}

static ACTIVE: AtomicU8 = AtomicU8::new(0);

/// The theme used by renderers that were not given one.
#[must_use]
pub fn active_theme() -> Theme {
    Theme::ALL
        .get(usize::from(ACTIVE.load(Ordering::Relaxed)))
        .copied()
        .unwrap_or_default()
}

pub fn set_active_theme(theme: Theme) {
    ACTIVE.store(theme as u8, Ordering::Relaxed);
}

const fn default_code(role: Role) -> &'static str {
    match role {
        Role::Plain => "",
        // The user's message (`InputCard`): bold text in the terminal's own colour.
        Role::Strong | Role::InputCard => "1",
        Role::Muted => "2",
        Role::Placeholder => "2;1",
        Role::Selection => "30;44;1",
        Role::SessionBadge => "30;46;1",
        Role::Badge => "38;2;255;255;204;48;5;53;1",
        Role::Wordmark => "38;2;255;255;204;1",
        Role::Prompt | Role::AccentStrong => "35;1",
        Role::Path => "34;1",
        Role::Accent | Role::CodeKeyword => "35",
        Role::Info | Role::DiffHunk | Role::Code => "36",
        Role::Link => "36;4",
        Role::Success | Role::DiffAdd | Role::CodeString => "32",
        Role::SuccessStrong => "32;1",
        Role::Warning | Role::CodeLiteral => "33",
        Role::WarningStrong => "33;1",
        Role::Error | Role::DiffRemove => "31",
        Role::ErrorStrong => "31;1",
        Role::Secondary | Role::MenuText => "38;5;245",
        Role::Notice | Role::MenuMatch => "38;5;250",
        Role::CodeKey => "34",
        Role::Spinner | Role::ComposerHint => "90",
        Role::SearchMatch => "7",
        Role::SearchCurrent => "43;30",
        Role::ComposerText => "38;5;252",
        Role::ComposerFolder => "38;5;110;1",
        Role::ComposerChip => "38;5;117;48;5;236",
        Role::ComposerChipAlert => "38;5;203;48;5;236",
        Role::MenuSelected => "38;5;252;48;5;238",
        Role::MenuDescription => "38;5;243",
        Role::MenuSelectedMatch => "38;5;255;48;5;238",
        Role::ArtGray => "38;2;128;128;128",
        Role::ArtOutline => "38;2;255;253;241",
        Role::ArtBody => "38;2;96;80;122",
        Role::ArtLight => "38;2;151;119;188",
        Role::ArtMid => "38;2;119;93;154",
        Role::ArtShadow => "38;2;76;61;99",
        Role::ArtEye => "38;2;157;128;193;1",
        Role::ArtBlushLight => "38;2;255;190;195",
        Role::ArtBlush => "38;2;255;125;139",
        Role::ArtBlushDeep => "38;2;255;88;110",
        Role::ArtPink => "38;2;255;154;171",
    }
}

const fn dim_code(role: Role) -> &'static str {
    match role {
        Role::Strong | Role::InputCard => "0",
        Role::Selection | Role::SessionBadge => "7",
        Role::Info | Role::DiffHunk | Role::Code => "2;36",
        Role::Path | Role::CodeKey => "2;34",
        Role::Prompt | Role::Accent | Role::AccentStrong | Role::CodeKeyword => "2;35",
        Role::Success | Role::SuccessStrong | Role::DiffAdd | Role::CodeString => "2;32",
        Role::Warning | Role::WarningStrong | Role::CodeLiteral => "2;33",
        Role::Error | Role::ErrorStrong | Role::DiffRemove => "2;31",
        Role::Link => "2;36;4",
        Role::Placeholder => "2",
        _ => default_code(role),
    }
}

const fn high_contrast_code(role: Role) -> &'static str {
    match role {
        // The terminal's own foreground stays readable on light and dark backgrounds.
        Role::Muted
        | Role::Placeholder
        | Role::Secondary
        | Role::Notice
        | Role::Spinner
        | Role::ComposerText
        | Role::ComposerHint
        | Role::MenuText
        | Role::MenuDescription
        | Role::MenuMatch
        | Role::ArtGray => "39",
        Role::InputCard => "1",
        Role::Selection
        | Role::SessionBadge
        | Role::SearchMatch
        | Role::MenuSelected
        | Role::MenuSelectedMatch => "1;7",
        Role::SearchCurrent => "1;4;7",
        Role::ComposerChip | Role::ComposerChipAlert => "1;4",
        Role::Info | Role::DiffHunk | Role::Code => "1;36",
        Role::Path | Role::CodeKey | Role::ComposerFolder => "1;34",
        Role::Prompt | Role::Accent | Role::AccentStrong | Role::CodeKeyword => "1;35",
        Role::Success | Role::SuccessStrong | Role::DiffAdd | Role::CodeString => "1;32",
        Role::Warning | Role::WarningStrong | Role::CodeLiteral => "1;33",
        Role::Error | Role::ErrorStrong | Role::DiffRemove => "1;31",
        Role::Link => "1;36;4",
        _ => default_code(role),
    }
}

const fn colour_blind_code(role: Role) -> &'static str {
    match role {
        Role::Success | Role::DiffAdd | Role::CodeString => "38;5;33",
        Role::SuccessStrong => "38;5;33;1",
        Role::Warning | Role::CodeLiteral => "38;5;220",
        Role::WarningStrong => "38;5;220;1",
        Role::Error | Role::DiffRemove => "38;5;208",
        Role::ErrorStrong => "38;5;208;1",
        Role::ComposerChipAlert => "38;5;208;48;5;236",
        _ => default_code(role),
    }
}

#[cfg(test)]
mod tests {
    use super::{Role, Theme};

    #[test]
    fn names_round_trip_and_accept_american_spelling() {
        for theme in Theme::ALL {
            assert_eq!(Theme::parse(theme.name()), Some(theme));
        }
        assert_eq!(Theme::parse(" Color-Blind "), Some(Theme::ColourBlind));
        assert_eq!(Theme::parse("solarized"), None);
    }

    #[test]
    fn colour_blind_never_uses_red_or_green() {
        for role in [
            Role::Success,
            Role::SuccessStrong,
            Role::Error,
            Role::ErrorStrong,
            Role::DiffAdd,
            Role::DiffRemove,
            Role::CodeString,
        ] {
            let code = Theme::ColourBlind.code(role);
            assert!(code.starts_with("38;5;"), "{role:?} uses {code}");
        }
    }
}
