//! Prices, effort levels and picks for the bundled Pollinations models.

use std::collections::BTreeMap;
use std::sync::LazyLock;

use crumb_agent::{AgentConfig, Modality, ProviderModel};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Catalog {
    provider: String,
    recommended: Vec<String>,
    efforts: Vec<String>,
    long_context: String,
    models: BTreeMap<String, Entry>,
}

/// Pollen per million tokens.
#[derive(Clone, Copy, Deserialize)]
struct Price {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: Option<f64>,
}

impl Price {
    fn json(self) -> Value {
        json!({
            "input": self.input,
            "output": self.output,
            "cacheRead": self.cache_read,
            "cacheWrite": self.cache_write,
        })
    }
}

#[derive(Deserialize)]
struct Entry {
    title: String,
    description: String,
    max_output: Option<u64>,
    #[serde(flatten)]
    price: Price,
    /// The higher rates for a long prompt.
    long: Option<Price>,
}

static CATALOG: LazyLock<Catalog> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../assets/model-catalog.json"))
        .expect("the bundled model catalog is valid")
});

/// Whether this is the bundled provider at its own endpoint, so the catalog applies.
fn is_bundled(config: &AgentConfig, provider_id: &str) -> bool {
    if provider_id != CATALOG.provider {
        return false;
    }
    let builtin = crate::builtin_agent_config();
    config
        .providers
        .get(provider_id)
        .zip(builtin.providers.get(provider_id))
        .is_some_and(|(mine, theirs)| mine.base_url == theirs.base_url)
}

/// Gives catalog models without effort levels of their own the standard ones.
pub(crate) fn apply_efforts(config: &mut AgentConfig) {
    if !is_bundled(config, &CATALOG.provider) {
        return;
    }
    let Some(provider) = config.providers.get_mut(&CATALOG.provider) else {
        return;
    };
    for model in &mut provider.models {
        if CATALOG.models.contains_key(&model.id) && model.reasoning_efforts.is_empty() {
            model.reasoning_efforts = CATALOG
                .efforts
                .iter()
                .map(|effort| (effort.clone(), Some(effort.clone())))
                .collect();
        }
    }
}

/// What an editor shows beside a model in its picker.
pub(crate) fn model_meta(
    config: &AgentConfig,
    provider_id: &str,
    model: &ProviderModel,
    default: bool,
) -> Value {
    let provider = config.providers.get(provider_id);
    let bundled = is_bundled(config, provider_id);
    let entry = CATALOG.models.get(&model.id).filter(|_| bundled);
    json!({
        "id": model.id,
        "title": entry.map(|entry| entry.title.as_str()).or(model.display_name.as_deref()),
        "about": entry.map(|entry| entry.description.as_str()),
        "provider": provider.map(|provider| provider.display_name.as_str()),
        "context": model
            .context_window
            .or_else(|| provider.and_then(|provider| provider.default_context_window)),
        "maxOutput": model
            .max_output_tokens
            .or_else(|| entry.and_then(|entry| entry.max_output)),
        "input": model.input,
        "efforts": model.reasoning_efforts.keys().collect::<Vec<_>>(),
        "tools": model.tool_calling,
        "vision": model.input.contains(&Modality::Image),
        "reasoning": !model.reasoning_efforts.is_empty(),
        "local": provider.is_some_and(|provider| {
            crate::local_models::is_local_provider(provider_id, provider)
        }),
        "default": default,
        "recommended": bundled && CATALOG.recommended.contains(&model.id),
        "price": entry.map(|entry| entry.price.json()),
        "longPrice": entry.and_then(|entry| entry.long).map(Price::json),
        "longContext": CATALOG.long_context,
    })
}

/// Pollen that `model`'s tokens cost on the bundled provider, when the
/// catalog prices it. Long-prompt rates are not applied, so very long
/// prompts read slightly low.
#[allow(clippy::cast_precision_loss)]
pub(crate) fn token_cost(
    config: &AgentConfig,
    provider_id: &str,
    model: &str,
    (input, cached, output): (u64, u64, u64),
) -> Option<f64> {
    if !is_bundled(config, provider_id) {
        return None;
    }
    let price = CATALOG.models.get(model)?.price;
    let cached = cached.min(input);
    let spent = (input - cached) as f64 * price.input
        + cached as f64 * price.cache_read
        + output as f64 * price.output;
    Some(spent / 1_000_000.0)
}

/// Whether the catalog lists a cached-input price for `model` on the bundled
/// provider, which means the provider caches its prompts.
pub(crate) fn has_cache_price(config: &AgentConfig, provider_id: &str, model: &str) -> bool {
    is_bundled(config, provider_id)
        && CATALOG
            .models
            .get(model)
            .is_some_and(|entry| entry.price.cache_read > 0.0)
}

#[cfg(test)]
mod tests {
    use super::{CATALOG, apply_efforts, model_meta};

    #[test]
    fn every_catalog_model_is_bundled() {
        let config = crate::builtin_agent_config();
        let models = &config.providers[&CATALOG.provider].models;
        for id in CATALOG.models.keys().chain(&CATALOG.recommended) {
            assert!(models.iter().any(|model| &model.id == id), "{id}");
        }
    }

    #[test]
    fn a_changed_endpoint_gets_no_prices_or_efforts() {
        let mut config = crate::builtin_agent_config();
        let provider = config
            .providers
            .get_mut(&CATALOG.provider)
            .expect("bundled provider");
        provider.base_url = "https://models.example.com/v1".to_owned();
        apply_efforts(&mut config);
        let model = &config.providers[&CATALOG.provider].models[0];
        assert!(model.reasoning_efforts.is_empty());
        let meta = model_meta(&config, &CATALOG.provider, model, false);
        assert!(meta["price"].is_null());
    }
}
