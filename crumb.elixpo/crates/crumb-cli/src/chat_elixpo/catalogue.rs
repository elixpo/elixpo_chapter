//! The `chat/` provider's model catalogue, read from `/models`.
//!
//! The list is fetched at sign-in and by `crumb chat models`, and kept in
//! `~/.crumb/chat-elixpo/models.json`; reading the agent config only reads
//! that file, never the network. Each item may carry `context_window` and
//! `capabilities: {tools, vision, reasoning}`. Without them, the pack ids
//! (quick, balanced, deep, code) are assumed to call tools with a 128k
//! window, and a named model's window and tool support are left unknown.

use std::collections::BTreeSet;
use std::io::Write;
use std::path::Path;

use anyhow::Result;
use crumb_agent::{AgentConfig, Modality, ProviderConfig, ProviderModel, ProviderProtocol};
use serde::{Deserialize, Serialize};

use super::{ChatApi, ChatOrigin, PROVIDER_ID, TokenStore, get_json, read_private, write_private};

pub(super) const CATALOGUE_FILE: &str = "models.json";
/// How the provider is labelled in `/model` and the config.
pub(crate) const DISPLAY_NAME: &str = "chat.elixpo (remote, connected)";
/// The window assumed for a pack whose window chat.elixpo does not report,
/// and the provider default for models with no window of their own.
pub(crate) const DEFAULT_CONTEXT_WINDOW: u64 = 128_000;
const PACKS: [&str; 4] = ["quick", "balanced", "deep", "code"];
const MAX_MODELS: usize = 500;
const MAX_MODEL_ID: usize = 128;

#[derive(Deserialize)]
struct ModelList {
    #[serde(default)]
    data: Vec<ModelItem>,
}

#[derive(Deserialize)]
struct ModelItem {
    id: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    context_window: Option<u64>,
    #[serde(default)]
    capabilities: Option<Capabilities>,
}

#[derive(Default, Deserialize)]
struct Capabilities {
    #[serde(default)]
    tools: Option<bool>,
    #[serde(default)]
    vision: Option<bool>,
}

/// Where a model's context window came from.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Window {
    /// chat.elixpo reported it.
    Reported,
    /// A pack chat.elixpo gave no window for: Crumb's 128k assumption.
    Assumed,
    /// A named model chat.elixpo gave no window for.
    Unknown,
}

/// One model of the catalogue.
#[derive(Debug, Eq, PartialEq)]
pub(crate) struct Entry {
    pub(crate) model: ProviderModel,
    pub(crate) window: Window,
}

#[cfg(test)]
/// Parses a `/models` answer in the `OpenAI` list shape. Items with an id
/// Crumb would not accept, and repeats, are left out.
pub(crate) fn parse(body: &[u8]) -> Result<Vec<Entry>> {
    use anyhow::Context as _;

    let list = serde_json::from_slice::<ModelList>(body)
        .context("chat.elixpo returned an invalid model list")?;
    Ok(entries(list))
}

fn entries(list: ModelList) -> Vec<Entry> {
    let mut seen = BTreeSet::new();
    list.data
        .into_iter()
        .filter(|item| valid_model_id(&item.id) && seen.insert(item.id.clone()))
        .take(MAX_MODELS)
        .map(entry)
        .collect()
}

fn entry(item: ModelItem) -> Entry {
    let pack = PACKS.contains(&item.id.as_str());
    let capabilities = item.capabilities.unwrap_or_default();
    let mut model = ProviderModel::new(item.id.as_str());
    model.input.insert(Modality::Text);
    if capabilities.vision == Some(true) {
        model.input.insert(Modality::Image);
    }
    model.tool_calling = capabilities.tools.unwrap_or(pack);
    model.display_name = item
        .name
        .as_deref()
        .map(super::clean)
        .filter(|name| !name.is_empty())
        .or_else(|| pack.then(|| format!("chat.elixpo {} pack", item.id)));
    let window = match item.context_window.filter(|window| *window > 0) {
        Some(window) => {
            model.context_window = Some(window);
            Window::Reported
        }
        None if pack => {
            model.context_window = Some(DEFAULT_CONTEXT_WINDOW);
            Window::Assumed
        }
        None => Window::Unknown,
    };
    Entry { model, window }
}

fn valid_model_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_MODEL_ID
        && id.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.' | '/' | ':')
        })
}

#[derive(Deserialize, Serialize)]
struct Cached {
    models: Vec<ProviderModel>,
}

/// Fetches `/models` and keeps it for the `chat/` provider.
pub(super) fn refresh(api: &ChatApi, store: &TokenStore) -> Result<Vec<Entry>> {
    let found = entries(get_json::<ModelList>(api, store, "/models")?);
    let cached = Cached {
        models: found.iter().map(|entry| entry.model.clone()).collect(),
    };
    write_private(store.dir(), CATALOGUE_FILE, &serde_json::to_vec(&cached)?)?;
    Ok(found)
}

fn load(dir: &Path) -> Option<Vec<ProviderModel>> {
    let text = read_private(&dir.join(CATALOGUE_FILE)).ok()??;
    Some(serde_json::from_str::<Cached>(&text).ok()?.models)
}

pub(super) fn cached_count(dir: &Path) -> usize {
    load(dir).map_or(0, |models| models.len())
}

/// The `chat/` provider for these models. It names no credential: the
/// native runtime fetches the token itself, for the chat.elixpo origin only.
pub(crate) fn provider_config(models: Vec<ProviderModel>, origin: &ChatOrigin) -> ProviderConfig {
    let mut provider = ProviderConfig::new(
        DISPLAY_NAME,
        ProviderProtocol::OpenAiCompletions,
        origin.api_base(),
    );
    provider.models = models;
    provider.default_input.insert(Modality::Text);
    provider.default_context_window = Some(DEFAULT_CONTEXT_WINDOW);
    provider
}

/// Adds the `chat/` provider to a loaded config when this computer is
/// signed in and has a catalogue. A provider the person named `chat`
/// themselves is left alone. Returns whether it was added. Never changes
/// the selected model: Pollinations stays the default.
pub(crate) fn apply_provider(config: &mut AgentConfig) -> bool {
    if config.providers.contains_key(PROVIDER_ID) {
        return false;
    }
    let Some(models) = super::state_dir()
        .and_then(|dir| load(&dir))
        .filter(|models| !models.is_empty())
    else {
        return false;
    };
    config.providers.insert(
        PROVIDER_ID.to_owned(),
        provider_config(models, &ChatOrigin::production()),
    );
    true
}

/// Takes out a provider [`apply_provider`] added, so it is never written to
/// `.crumb/agent.json`. A `chat/` route stays; without the provider it
/// reports that sign-in is needed.
pub(crate) fn strip_provider(config: &mut AgentConfig, added: bool) {
    if added {
        config.providers.remove(PROVIDER_ID);
    }
}

/// `crumb chat models`: refreshes and lists the catalogue.
pub(super) fn list(api: &ChatApi, store: &TokenStore, writer: &mut dyn Write) -> Result<()> {
    let entries = refresh(api, store)?;
    writeln!(
        writer,
        "◆ chat.elixpo models · remote, charged to your plan"
    )?;
    if entries.is_empty() {
        writeln!(writer, "  chat.elixpo offers no models to Crumb right now")?;
    }
    for entry in &entries {
        let window = match (entry.window, entry.model.context_window) {
            (Window::Reported, Some(window)) => format!("{}k context", window / 1000),
            (Window::Assumed, Some(window)) => format!("~{}k context (assumed)", window / 1000),
            _ => "context unknown".to_owned(),
        };
        let tools = if entry.model.tool_calling {
            "tools"
        } else {
            "tools unknown"
        };
        let vision = if entry.model.input.contains(&Modality::Image) {
            " · vision"
        } else {
            ""
        };
        writeln!(
            writer,
            "  chat/{:<28} {window} · {tools}{vision}",
            entry.model.id
        )?;
    }
    writeln!(
        writer,
        "  Choose one with `/model use chat/<id>`; Pollinations stays your default."
    )?;
    Ok(())
}
