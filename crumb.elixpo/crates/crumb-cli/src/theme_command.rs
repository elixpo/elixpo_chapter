//! `/theme`, `CRUMB_THEME` and the saved colour palette.

use std::fmt::Write as _;
use std::io::Write;

use anyhow::Result;
use crumb_ui::{Role, Theme, active_theme, set_active_theme};
use nu_ansi_term::{Color, Style};

const SETTINGS_KEY: &str = "theme";
const VARIABLE: &str = "CRUMB_THEME";

/// Activates `CRUMB_THEME`, or else the saved theme, for this process.
pub(crate) fn load() {
    let saved = crate::user_settings::read_string(SETTINGS_KEY);
    set_active_theme(startup_theme(environment().as_deref(), saved.as_deref()));
}

fn environment() -> Option<String> {
    std::env::var(VARIABLE).ok()
}

fn startup_theme(environment: Option<&str>, saved: Option<&str>) -> Theme {
    environment
        .and_then(Theme::parse)
        .or_else(|| saved.and_then(Theme::parse))
        .unwrap_or_default()
}

/// The active palette's `role` as a line-editor style.
pub(crate) fn style(role: Role) -> Style {
    style_from(active_theme().code(role))
}

fn style_from(code: &str) -> Style {
    let mut style = Style::new();
    let mut parts = code.split(';').filter_map(|part| part.parse::<u8>().ok());
    while let Some(part) = parts.next() {
        match part {
            1 => style.is_bold = true,
            2 => style.is_dimmed = true,
            4 => style.is_underline = true,
            7 => style.is_reverse = true,
            35 => style.foreground = Some(Color::Magenta),
            39 => style.foreground = Some(Color::Default),
            90 => style.foreground = Some(Color::DarkGray),
            // `38;5;n` and `48;5;n`: skip the `5`.
            38 => style.foreground = parts.nth(1).map(Color::Fixed),
            48 => style.background = parts.nth(1).map(Color::Fixed),
            _ => {}
        }
    }
    style
}

pub(crate) fn completion_entries() -> Vec<(String, String)> {
    Theme::ALL
        .into_iter()
        .map(|theme| {
            (
                format!("/theme {}", theme.name()),
                theme.description().to_owned(),
            )
        })
        .collect()
}

/// Every palette, each with a sample of its colours when `color` is on.
fn listing(current: Theme, color: bool) -> String {
    let mut listing = String::from("Themes\n");
    for theme in Theme::ALL {
        let marker = if theme == current { "●" } else { "○" };
        let _ = writeln!(
            listing,
            "  {marker} {:<14} {}",
            theme.name(),
            theme.description()
        );
        if color {
            let samples = [
                ("prompt", Role::Prompt),
                ("accent", Role::Accent),
                ("success", Role::Success),
                ("warning", Role::Warning),
                ("error", Role::Error),
                ("muted", Role::Muted),
                ("+added", Role::DiffAdd),
                ("-removed", Role::DiffRemove),
                ("code", Role::Code),
            ]
            .map(|(label, role)| theme.paint(label, role));
            let _ = writeln!(listing, "      {}", samples.join("  "));
        }
    }
    listing.push_str("Switch with /theme <name>. CRUMB_THEME overrides the saved choice.");
    listing
}

/// Runs `/theme` or `/theme <name>`.
pub(crate) fn run_command(command: &str, color: bool, writer: &mut dyn Write) -> Result<()> {
    let name = command.strip_prefix("/theme").unwrap_or_default().trim();
    if name.is_empty() {
        writeln!(writer, "{}", listing(active_theme(), color))?;
        return Ok(());
    }
    let Some(theme) = Theme::parse(name) else {
        let names = Theme::ALL.map(Theme::name).join("|");
        writeln!(writer, "usage: /theme [{names}]")?;
        return Ok(());
    };
    set_active_theme(theme);
    writeln!(writer, "◆ Theme: {}", theme.name())?;
    match crate::user_settings::path() {
        Some(path) => match crate::user_settings::save_string(&path, SETTINGS_KEY, theme.name()) {
            Ok(()) => writeln!(writer, "  Saved to {}", path.display())?,
            Err(error) => {
                writeln!(writer, "  Not saved, applies to this session: {error:#}")?;
            }
        },
        None => writeln!(
            writer,
            "  Not saved, applies to this session: no home directory"
        )?,
    }
    if environment().as_deref().and_then(Theme::parse).is_some() {
        writeln!(
            writer,
            "  {VARIABLE} is set and overrides it on the next start"
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Color, Role, Style, Theme, listing, startup_theme, style_from};

    #[test]
    fn the_environment_overrides_the_saved_theme() {
        assert_eq!(startup_theme(Some("dim"), Some("colour-blind")), Theme::Dim);
        assert_eq!(
            startup_theme(Some("nonsense"), Some("colour-blind")),
            Theme::ColourBlind
        );
        assert_eq!(startup_theme(None, None), Theme::Default);
    }

    #[test]
    fn line_editor_styles_match_the_default_palette() {
        let style = |role| style_from(Theme::Default.code(role));
        assert_eq!(
            style(Role::ComposerText),
            Style::new().fg(Color::Fixed(252))
        );
        assert_eq!(
            style(Role::MenuSelected),
            Style::new().fg(Color::Fixed(252)).on(Color::Fixed(238))
        );
        assert_eq!(style(Role::ComposerHint), Style::new().fg(Color::DarkGray));
        assert_eq!(style(Role::Accent), Style::new().fg(Color::Magenta));
    }

    #[test]
    fn the_listing_has_no_escapes_without_colour() {
        for theme in Theme::ALL {
            let plain = listing(theme, false);
            assert!(!plain.contains('\x1b'), "{plain}");
            assert!(plain.contains("high-contrast"));
        }
        assert!(listing(Theme::Default, true).contains("\x1b[32m+added\x1b[0m"));
    }
}
