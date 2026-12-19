//! Optional Vi editing for the composer, toggled with `/vim`.
//!
//! The composer edits in Emacs style by default. With Vi editing on, the
//! composer runs reedline's `Vi` machine instead. Crumb's own bindings (menu
//! triggers, Tab, new-line chords, transcript scrolling and so on) are
//! carried into the Vi insert keymap, and the ones that do not type text are
//! carried into normal mode too, so nothing Crumb-specific is lost.
//!
//! The preference lives in `~/.crumb/settings.json` as
//! `"editing_mode": "vi"` and is shared by every workspace. A missing or
//! unreadable file means Emacs, so startup never fails because of it.

use std::borrow::Cow;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};

use anyhow::{Context, Result};
use reedline::{
    EditMode, Emacs, KeyCode, KeyModifiers, Keybindings, PromptEditMode, PromptViMode,
    ReedlineEvent, ReedlineRawEvent, Vi, default_emacs_keybindings, default_vi_insert_keybindings,
    default_vi_normal_keybindings, default_vi_visual_keybindings,
};
use serde_json::Value;

const SETTINGS_KEY: &str = "editing_mode";

/// Whether the composer edits in Vi style. Read by the composer on every key,
/// so `/vim` takes effect at the next prompt without rebuilding the editor.
static VI_ENABLED: AtomicBool = AtomicBool::new(false);

/// The composer's current Vi state, recorded whenever reedline asks for it so
/// the prompt can show it. `0` means Emacs.
static VI_STATE: AtomicU8 = AtomicU8::new(0);

/// How the composer edits text.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) enum EditingMode {
    #[default]
    Emacs,
    Vi,
}

impl EditingMode {
    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value.trim().to_ascii_lowercase().as_str() {
            "emacs" => Some(Self::Emacs),
            "vi" | "vim" => Some(Self::Vi),
            _ => None,
        }
    }

    const fn as_str(self) -> &'static str {
        match self {
            Self::Emacs => "emacs",
            Self::Vi => "vi",
        }
    }
}

pub(crate) fn current() -> EditingMode {
    if VI_ENABLED.load(Ordering::Relaxed) {
        EditingMode::Vi
    } else {
        EditingMode::Emacs
    }
}

fn set_current(mode: EditingMode) {
    VI_ENABLED.store(mode == EditingMode::Vi, Ordering::Relaxed);
}

fn settings_path() -> Option<PathBuf> {
    Some(
        directories::BaseDirs::new()?
            .home_dir()
            .join(".crumb")
            .join("settings.json"),
    )
}

/// Reads the editing mode from a settings document. Anything unexpected
/// falls back to Emacs.
pub(crate) fn parse_settings(bytes: &[u8]) -> EditingMode {
    serde_json::from_slice::<Value>(bytes)
        .ok()
        .and_then(|value| {
            value
                .get(SETTINGS_KEY)
                .and_then(Value::as_str)
                .and_then(EditingMode::parse)
        })
        .unwrap_or_default()
}

/// Applies the saved editing mode. Called once when the composer is created.
pub(crate) fn load_saved() {
    let mode = settings_path()
        .and_then(|path| fs::read(path).ok())
        .map_or(EditingMode::Emacs, |bytes| parse_settings(&bytes));
    set_current(mode);
}

/// Returns the settings document with the editing mode set, keeping every
/// other key as it was.
fn updated_settings(existing: Option<&[u8]>, mode: EditingMode) -> Value {
    let mut map = existing
        .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
        .and_then(|value| match value {
            Value::Object(map) => Some(map),
            _ => None,
        })
        .unwrap_or_default();
    map.insert(
        SETTINGS_KEY.to_owned(),
        Value::String(mode.as_str().to_owned()),
    );
    Value::Object(map)
}

fn save(path: &Path, mode: EditingMode) -> Result<()> {
    let existing = fs::read(path).ok();
    let mut encoded = serde_json::to_vec_pretty(&updated_settings(existing.as_deref(), mode))
        .context("failed to encode settings")?;
    encoded.push(b'\n');
    let parent = path.parent().context("settings path has no parent")?;
    fs::create_dir_all(parent).with_context(|| format!("failed to create {}", parent.display()))?;
    // Write beside the file and rename, so a crash never leaves it half written.
    let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
    fs::write(&temporary, &encoded)
        .with_context(|| format!("failed to write {}", temporary.display()))?;
    fs::rename(&temporary, path).with_context(|| {
        let _ = fs::remove_file(&temporary);
        format!("failed to save {}", path.display())
    })
}

/// Works out the mode `/vim` asks for: `on`, `off`, or a toggle.
pub(crate) fn requested_mode(command: &str, now: EditingMode) -> Option<EditingMode> {
    match command.trim().strip_prefix("/vim").map(str::trim) {
        Some("") => Some(match now {
            EditingMode::Emacs => EditingMode::Vi,
            EditingMode::Vi => EditingMode::Emacs,
        }),
        Some("on") => Some(EditingMode::Vi),
        Some("off") => Some(EditingMode::Emacs),
        _ => None,
    }
}

/// Runs `/vim`, `/vim on` or `/vim off`.
pub(crate) fn run_command(command: &str, writer: &mut dyn Write) -> Result<()> {
    let Some(mode) = requested_mode(command, current()) else {
        writeln!(writer, "usage: /vim [on|off]")?;
        return Ok(());
    };
    set_current(mode);
    match mode {
        EditingMode::Vi => writeln!(
            writer,
            "◆ Vim editing on: Esc for normal mode, i or a to insert. Crumb's keys still work in insert mode."
        )?,
        EditingMode::Emacs => writeln!(writer, "◆ Vim editing off: the composer uses Emacs keys")?,
    }
    match settings_path() {
        Some(path) => match save(&path, mode) {
            Ok(()) => writeln!(writer, "  Saved to {}", path.display())?,
            Err(error) => writeln!(writer, "  Not saved, applies to this session: {error:#}")?,
        },
        None => writeln!(
            writer,
            "  Not saved, applies to this session: no home directory"
        )?,
    }
    Ok(())
}

/// Crumb's bindings: the entries of its Emacs keymap that reedline's default
/// Emacs keymap does not have.
fn crumb_bindings(crumb_emacs: &Keybindings) -> Vec<(KeyModifiers, KeyCode, ReedlineEvent)> {
    let defaults = default_emacs_keybindings();
    crumb_emacs
        .get_keybindings()
        .iter()
        .filter(|(combo, event)| {
            defaults
                .find_binding(combo.modifier, combo.key_code)
                .as_ref()
                != Some(*event)
        })
        .map(|(combo, event)| (combo.modifier, combo.key_code, event.clone()))
        .collect()
}

fn edits_text(event: &ReedlineEvent) -> bool {
    match event {
        ReedlineEvent::Edit(_) => true,
        ReedlineEvent::Multiple(events) | ReedlineEvent::UntilFound(events) => {
            events.iter().any(edits_text)
        }
        _ => false,
    }
}

/// Normal mode keeps the bindings that neither type text nor take a key the
/// Vi grammar reads as a command (`/`, `?`, letters).
fn fits_normal_mode(modifiers: KeyModifiers, code: KeyCode, event: &ReedlineEvent) -> bool {
    let typed_key = matches!(code, KeyCode::Char(_))
        && (modifiers == KeyModifiers::NONE || modifiers == KeyModifiers::SHIFT);
    !typed_key && !edits_text(event)
}

/// Vi insert keymap with every Crumb binding added.
pub(crate) fn vi_insert_keybindings(crumb_emacs: &Keybindings) -> Keybindings {
    let mut keybindings = default_vi_insert_keybindings();
    for (modifiers, code, event) in crumb_bindings(crumb_emacs) {
        keybindings.add_binding(modifiers, code, event);
    }
    keybindings
}

/// Vi normal keymap with Crumb's non-typing bindings (scrolling, Tab, the
/// external editor, tool output) added.
pub(crate) fn vi_normal_keybindings(crumb_emacs: &Keybindings) -> Keybindings {
    let mut keybindings = default_vi_normal_keybindings();
    for (modifiers, code, event) in crumb_bindings(crumb_emacs) {
        if fits_normal_mode(modifiers, code, &event) {
            keybindings.add_binding(modifiers, code, event);
        }
    }
    keybindings
}

enum ActiveMode {
    Emacs(Emacs),
    Vi(Box<Vi>),
}

/// The composer's key machine: Emacs or Vi, following `/vim`.
pub(crate) struct ComposerKeymap {
    crumb_emacs: Keybindings,
    active: ActiveMode,
}

impl ComposerKeymap {
    pub(crate) fn new(crumb_emacs: Keybindings) -> Self {
        let active = Self::build(&crumb_emacs, current());
        Self {
            crumb_emacs,
            active,
        }
    }

    fn build(crumb_emacs: &Keybindings, mode: EditingMode) -> ActiveMode {
        match mode {
            EditingMode::Emacs => ActiveMode::Emacs(Emacs::new(crumb_emacs.clone())),
            EditingMode::Vi => ActiveMode::Vi(Box::new(Vi::new(
                vi_insert_keybindings(crumb_emacs),
                vi_normal_keybindings(crumb_emacs),
                default_vi_visual_keybindings(),
            ))),
        }
    }

    const fn mode(&self) -> EditingMode {
        match self.active {
            ActiveMode::Emacs(_) => EditingMode::Emacs,
            ActiveMode::Vi(_) => EditingMode::Vi,
        }
    }

    pub(crate) fn parse_event(&mut self, event: ReedlineRawEvent) -> ReedlineEvent {
        let wanted = current();
        if self.mode() != wanted {
            self.active = Self::build(&self.crumb_emacs, wanted);
        }
        match &mut self.active {
            ActiveMode::Emacs(emacs) => emacs.parse_event(event),
            ActiveMode::Vi(vi) => {
                let event = vi.parse_event(event);
                apply_vi_switches(vi, &event);
                event
            }
        }
    }

    pub(crate) fn edit_mode(&self) -> PromptEditMode {
        // Until the next key rebuilds the machine after `/vim`, report the
        // mode the rebuilt one starts in.
        let mode = match (&self.active, current()) {
            (ActiveMode::Vi(vi), EditingMode::Vi) => vi.edit_mode(),
            (_, EditingMode::Vi) => PromptEditMode::Vi(PromptViMode::Insert),
            (_, EditingMode::Emacs) => PromptEditMode::Emacs,
        };
        VI_STATE.store(state_code(&mode), Ordering::Relaxed);
        mode
    }
}

/// Crumb wraps the Vi machine, and reedline hands a `SwitchMode` only to the
/// outer edit mode, so apply Vi's own mode switches here.
fn apply_vi_switches(vi: &mut Vi, event: &ReedlineEvent) {
    match event {
        ReedlineEvent::SwitchMode(PromptEditMode::Vi(_)) => {
            let _ = vi.handle_mode_specific_event(event.clone());
        }
        ReedlineEvent::Multiple(events) => {
            for event in events {
                apply_vi_switches(vi, event);
            }
        }
        _ => {}
    }
}

const fn state_code(mode: &PromptEditMode) -> u8 {
    match mode {
        PromptEditMode::Vi(PromptViMode::Insert) => 1,
        PromptEditMode::Vi(PromptViMode::Normal) => 2,
        PromptEditMode::Vi(PromptViMode::Visual) => 3,
        _ => 0,
    }
}

const fn state_label(code: u8) -> Option<&'static str> {
    match code {
        1 => Some("INSERT"),
        2 => Some("NORMAL"),
        3 => Some("VISUAL"),
        _ => None,
    }
}

/// Prefixes the composer status with the Vi mode while Vi editing is on.
pub(crate) fn decorate_status(status: &str) -> Cow<'_, str> {
    match state_label(VI_STATE.load(Ordering::Relaxed)).filter(|_| current() == EditingMode::Vi) {
        Some(label) => Cow::Owned(format!("{label}  {status}")),
        None => Cow::Borrowed(status),
    }
}

#[cfg(test)]
mod tests {
    use reedline::{EditCommand, KeyCode, KeyModifiers, ReedlineEvent};

    use super::{
        EditingMode, crumb_bindings, parse_settings, requested_mode, state_code, state_label,
        updated_settings, vi_insert_keybindings, vi_normal_keybindings,
    };

    #[test]
    fn vi_insert_mode_keeps_every_crumb_binding() {
        let crumb = crate::crumb_keybindings();
        let extras = crumb_bindings(&crumb);
        assert!(extras.len() >= 7, "Crumb adds its own bindings: {extras:?}");
        let insert = vi_insert_keybindings(&crumb);
        for (modifiers, code, event) in extras {
            assert_eq!(
                insert.find_binding(modifiers, code),
                Some(event),
                "{modifiers:?} {code:?} is missing in vi insert mode"
            );
        }
    }

    #[test]
    fn vi_insert_mode_has_menu_triggers_newlines_and_scrolling() {
        let insert = vi_insert_keybindings(&crate::crumb_keybindings());
        for trigger in ['/', '@', '?'] {
            assert!(matches!(
                insert.find_binding(KeyModifiers::NONE, KeyCode::Char(trigger)),
                Some(ReedlineEvent::Multiple(_))
            ));
        }
        let newline = Some(ReedlineEvent::Edit(vec![EditCommand::InsertNewline]));
        assert_eq!(
            insert.find_binding(KeyModifiers::SHIFT, KeyCode::Enter),
            newline
        );
        assert_eq!(
            insert.find_binding(KeyModifiers::ALT, KeyCode::Enter),
            newline
        );
        assert_eq!(
            insert.find_binding(KeyModifiers::CONTROL, KeyCode::Char('j')),
            newline
        );
        assert!(
            insert
                .find_binding(KeyModifiers::NONE, KeyCode::Tab)
                .is_some()
        );
        assert_eq!(
            insert.find_binding(KeyModifiers::NONE, KeyCode::PageUp),
            Some(ReedlineEvent::ExecuteHostCommand(
                "crumb:transcript-page-up".to_owned()
            ))
        );
    }

    #[test]
    fn vi_normal_mode_scrolls_but_leaves_command_keys_alone() {
        let normal = vi_normal_keybindings(&crate::crumb_keybindings());
        assert_eq!(
            normal.find_binding(KeyModifiers::NONE, KeyCode::PageDown),
            Some(ReedlineEvent::ExecuteHostCommand(
                "crumb:transcript-page-down".to_owned()
            ))
        );
        assert_eq!(
            normal.find_binding(KeyModifiers::CONTROL, KeyCode::Char('g')),
            Some(ReedlineEvent::OpenEditor)
        );
        assert_eq!(
            normal.find_binding(KeyModifiers::CONTROL, KeyCode::Char('o')),
            Some(ReedlineEvent::ExecuteHostCommand(
                crate::TOGGLE_LATEST_TOOL_OUTPUT.to_owned()
            ))
        );
        assert_eq!(
            normal.find_binding(KeyModifiers::NONE, KeyCode::F(9)),
            Some(ReedlineEvent::ExecuteHostCommand(
                crate::TOGGLE_SELECTION.to_owned()
            ))
        );
        assert_eq!(
            normal.find_binding(KeyModifiers::NONE, KeyCode::Char('/')),
            None
        );
        assert_ne!(
            normal.find_binding(KeyModifiers::SHIFT, KeyCode::Enter),
            Some(ReedlineEvent::Edit(vec![EditCommand::InsertNewline]))
        );
    }

    #[test]
    fn vi_machine_opens_menus_in_insert_and_scrolls_in_normal() {
        use crossterm::event::{Event, KeyEvent};
        use reedline::{EditMode, PromptEditMode, PromptViMode, ReedlineRawEvent};

        let key = |code, modifiers| {
            ReedlineRawEvent::try_from(Event::Key(KeyEvent::new(code, modifiers)))
                .expect("key events convert")
        };
        let super::ActiveMode::Vi(mut vi) =
            super::ComposerKeymap::build(&crate::crumb_keybindings(), EditingMode::Vi)
        else {
            panic!("vi mode builds a vi machine");
        };
        assert_eq!(vi.edit_mode(), PromptEditMode::Vi(PromptViMode::Insert));
        assert!(matches!(
            vi.parse_event(key(KeyCode::Char('/'), KeyModifiers::NONE)),
            ReedlineEvent::Multiple(events) if events.contains(&ReedlineEvent::Menu("completion_menu".to_owned()))
        ));
        let _ = vi.parse_event(key(KeyCode::Esc, KeyModifiers::NONE));
        assert_eq!(vi.edit_mode(), PromptEditMode::Vi(PromptViMode::Normal));
        assert_eq!(
            vi.parse_event(key(KeyCode::PageUp, KeyModifiers::NONE)),
            ReedlineEvent::ExecuteHostCommand("crumb:transcript-page-up".to_owned())
        );
        let _ = vi.parse_event(key(KeyCode::Char('v'), KeyModifiers::NONE));
        assert_eq!(vi.edit_mode(), PromptEditMode::Vi(PromptViMode::Visual));
        let event = vi.parse_event(key(KeyCode::Delete, KeyModifiers::NONE));
        super::apply_vi_switches(&mut vi, &event);
        assert_eq!(vi.edit_mode(), PromptEditMode::Vi(PromptViMode::Normal));
    }

    #[test]
    fn settings_parse_with_emacs_as_the_fallback() {
        assert_eq!(parse_settings(br#"{"editing_mode":"vi"}"#), EditingMode::Vi);
        assert_eq!(
            parse_settings(br#"{"editing_mode":"Vim"}"#),
            EditingMode::Vi
        );
        assert_eq!(
            parse_settings(br#"{"editing_mode":"emacs"}"#),
            EditingMode::Emacs
        );
        assert_eq!(
            parse_settings(br#"{"editing_mode":"helix"}"#),
            EditingMode::Emacs
        );
        assert_eq!(parse_settings(b"{}"), EditingMode::Emacs);
        assert_eq!(parse_settings(b"not json"), EditingMode::Emacs);
    }

    #[test]
    fn saving_keeps_other_settings() {
        let updated = updated_settings(
            Some(br#"{"other":1,"editing_mode":"vi"}"#),
            EditingMode::Emacs,
        );
        assert_eq!(updated["other"], 1);
        assert_eq!(updated["editing_mode"], "emacs");
        let fresh = updated_settings(Some(b"[]"), EditingMode::Vi);
        let encoded = serde_json::to_vec(&fresh).expect("settings encode");
        assert_eq!(parse_settings(&encoded), EditingMode::Vi);
    }

    #[test]
    fn vim_command_toggles_or_sets() {
        assert_eq!(
            requested_mode("/vim", EditingMode::Emacs),
            Some(EditingMode::Vi)
        );
        assert_eq!(
            requested_mode("/vim", EditingMode::Vi),
            Some(EditingMode::Emacs)
        );
        assert_eq!(
            requested_mode("/vim on", EditingMode::Vi),
            Some(EditingMode::Vi)
        );
        assert_eq!(
            requested_mode("/vim off", EditingMode::Vi),
            Some(EditingMode::Emacs)
        );
        assert_eq!(requested_mode("/vim maybe", EditingMode::Vi), None);
    }

    #[test]
    fn mode_labels() {
        use reedline::{PromptEditMode, PromptViMode};
        let label = |mode| state_label(state_code(&mode));
        assert_eq!(label(PromptEditMode::Emacs), None);
        assert_eq!(
            label(PromptEditMode::Vi(PromptViMode::Normal)),
            Some("NORMAL")
        );
        assert_eq!(
            label(PromptEditMode::Vi(PromptViMode::Insert)),
            Some("INSERT")
        );
    }
}
