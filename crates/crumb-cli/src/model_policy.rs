//! The built-in model routes, read from `assets/model-policy.json`. Other
//! Elixpo apps fetch the same file by release tag.

use std::sync::LazyLock;

use crumb_agent::{AgentConfig, Modality};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub(crate) struct ModelPolicy {
    pub(crate) provider: String,
    pub(crate) default_pack: String,
    pub(crate) packs: Vec<PolicyPack>,
    pub(crate) text_to_speech: String,
    pub(crate) routes: PolicyRoutes,
    #[serde(default)]
    pub(crate) retired: Retired,
}

/// Defaults an older Crumb wrote into `.crumb/agent.json`.
#[derive(Debug, Default, Deserialize)]
pub(crate) struct Retired {
    /// `models.text` lists that were once the built-in default, in order.
    pub(crate) text_routes: Vec<Vec<String>>,
    /// Bundled models Crumb no longer offers.
    pub(crate) models: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub(crate) struct PolicyPack {
    pub(crate) id: String,
    pub(crate) label: String,
    pub(crate) router: String,
    pub(crate) coder: String,
    pub(crate) vision: String,
    pub(crate) image_generation: String,
}

#[derive(Debug, Deserialize)]
pub(crate) struct PolicyRoutes {
    pub(crate) transcription: Vec<String>,
}

pub(crate) static MODEL_POLICY: LazyLock<ModelPolicy> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../assets/model-policy.json"))
        .expect("the bundled model policy is valid")
});

/// Brings a config saved by an older Crumb up to the bundled Pollinations
/// models, so the built-in packs apply to it again.
///
/// Only the bundled provider at its own endpoint changes. Missing bundled
/// models are added. A `models.text` list that is exactly an old built-in
/// default, with no pack chosen, becomes the current default; any other
/// list was picked by someone and stays. Retired models go only when no
/// route names them.
pub(crate) fn refresh_bundled_models(config: &mut AgentConfig) {
    let policy = &*MODEL_POLICY;
    let builtin = crate::builtin_agent_config();
    let Some(bundled) = builtin.providers.get(&policy.provider) else {
        return;
    };
    if config
        .providers
        .get(&policy.provider)
        .is_none_or(|provider| provider.base_url != bundled.base_url)
    {
        return;
    }
    let mut refreshed = config.clone();
    if refreshed.active_model_pack.is_none()
        && has_retired_text_default(&refreshed)
        && let Some(text) = builtin.models.get(&Modality::Text)
    {
        refreshed.models.insert(Modality::Text, text.clone());
    }
    let in_use = |candidate: &AgentConfig, model: &str| {
        let mut routes = candidate.clone();
        routes.providers.clear();
        let pattern = format!(
            "\"provider\":{},\"model\":{}",
            serde_json::Value::from(policy.provider.as_str()),
            serde_json::Value::from(model)
        );
        serde_json::to_string(&routes)
            .ok()
            .is_none_or(|json| json.contains(&pattern))
    };
    let unused = policy
        .retired
        .models
        .iter()
        .filter(|model| !in_use(&refreshed, model.as_str()))
        .collect::<Vec<_>>();
    if let Some(provider) = refreshed.providers.get_mut(&policy.provider) {
        provider.models.retain(|model| !unused.contains(&&model.id));
        for model in &bundled.models {
            if !provider.models.iter().any(|known| known.id == model.id) {
                provider.models.push(model.clone());
            }
        }
    }
    if refreshed.validate().is_ok() {
        *config = refreshed;
    }
}

fn has_retired_text_default(config: &AgentConfig) -> bool {
    let provider = &MODEL_POLICY.provider;
    let Some(routes) = config.models.get(&Modality::Text) else {
        return false;
    };
    let retired = |model: &String| {
        MODEL_POLICY.retired.models.contains(model)
            || MODEL_POLICY
                .retired
                .text_routes
                .iter()
                .any(|route| route.contains(model))
    };
    // Any text route made only of retired built-in models moves to the
    // current default; a route naming another model was chosen on purpose.
    !routes.is_empty()
        && routes
            .iter()
            .all(|route| route.provider == *provider && retired(&route.model))
}

#[cfg(test)]
mod tests {
    use crumb_agent::{AgentConfig, AgentLimits, Modality, ModelRoute};
    use serde_json::Value;

    use super::{MODEL_POLICY, refresh_bundled_models};

    fn json(text: &str) -> Value {
        serde_json::from_str(text).expect("valid JSON")
    }

    #[test]
    fn default_config_agrees_with_the_policy() {
        let policy = json(include_str!("../assets/model-policy.json"));
        let config = json(include_str!("../assets/default-agent.json"));
        for (modality, models) in policy["routes"].as_object().expect("routes") {
            let configured = config["models"][modality]
                .as_array()
                .expect("configured routes")
                .iter()
                .map(|route| route["model"].clone())
                .collect::<Vec<_>>();
            assert_eq!(Some(&configured), models.as_array(), "{modality}");
        }
        assert_eq!(config["active_model_pack"], policy["default_pack"]);
    }

    #[test]
    fn every_policy_model_is_declared_by_the_default_provider() {
        let config: AgentConfig =
            serde_json::from_str(include_str!("../assets/default-agent.json")).expect("config");
        let declared = &config.providers[&MODEL_POLICY.provider].models;
        let packs = MODEL_POLICY.packs.iter().flat_map(|pack| {
            [
                &pack.router,
                &pack.coder,
                &pack.vision,
                &pack.image_generation,
            ]
        });
        for model in packs.chain([&MODEL_POLICY.text_to_speech]) {
            assert!(
                declared.iter().any(|candidate| &candidate.id == model),
                "{model}"
            );
        }
    }

    /// `.crumb/agent.json` as Crumb 2.0 wrote it: Nova models and no pack.
    fn config_from_crumb_2_0() -> AgentConfig {
        let mut config = crate::builtin_agent_config();
        let route = |model: &str| ModelRoute {
            provider: "pollinations".to_owned(),
            model: model.to_owned(),
            reasoning_effort: None,
        };
        let provider = config.providers.get_mut("pollinations").expect("provider");
        let template = provider.models[0].clone();
        provider
            .models
            .retain(|model| !model.id.starts_with("openai/gpt-") && !model.id.contains("-5.3"));
        for id in [
            "nova-fast",
            "nova",
            "qwen-coder",
            "Circuit-Overtime/OreoLook",
        ] {
            let mut model = template.clone();
            model.id = id.to_owned();
            provider.models.push(model);
        }
        config.models.insert(
            Modality::Text,
            vec![route("nova-fast"), route("qwen-coder")],
        );
        config.model_packs.clear();
        config.active_model_pack = None;
        config.validate().expect("old config is valid");
        config
    }

    fn model_ids(config: &AgentConfig) -> Vec<&str> {
        config.providers["pollinations"]
            .models
            .iter()
            .map(|model| model.id.as_str())
            .collect()
    }

    #[test]
    fn an_old_default_config_gets_the_built_in_packs() {
        let mut config = config_from_crumb_2_0();
        crate::apply_builtin_model_packs(&mut config);
        assert_eq!(config.active_model_pack.as_deref(), Some("balanced"));
        assert_eq!(
            config.model_packs["balanced"].coder.model,
            "openai/gpt-6.2-sol"
        );
        let text = &config.models[&Modality::Text];
        assert_eq!(text[0].model, "openai/gpt-6-luna");
        let ids = model_ids(&config);
        assert!(ids.contains(&"openai/gpt-6.2-sol"));
        assert!(!ids.contains(&"nova-fast"));
        assert!(!ids.contains(&"Circuit-Overtime/OreoLook"));
    }

    #[test]
    fn a_model_the_user_picked_is_kept() {
        let mut config = config_from_crumb_2_0();
        let provider = config.providers.get_mut("pollinations").expect("provider");
        let mut picked = provider.models[0].clone();
        "my-fine-tune".clone_into(&mut picked.id);
        provider.models.push(picked);
        let text = config.models.get_mut(&Modality::Text).expect("text");
        text.truncate(1);
        "my-fine-tune".clone_into(&mut text[0].model);
        refresh_bundled_models(&mut config);
        assert_eq!(config.active_model_pack, None);
        assert_eq!(config.models[&Modality::Text][0].model, "my-fine-tune");
        let ids = model_ids(&config);
        assert!(ids.contains(&"my-fine-tune"));
        assert!(!ids.contains(&"nova-fast"));
        assert!(ids.contains(&"openai/gpt-6.2-sol"));
    }

    #[test]
    fn any_route_of_retired_models_moves_to_balanced() {
        let mut config = config_from_crumb_2_0();
        let text = config.models.get_mut(&Modality::Text).expect("text");
        text.reverse();
        crate::apply_builtin_model_packs(&mut config);
        assert_eq!(config.active_model_pack.as_deref(), Some("balanced"));
        assert_eq!(config.models[&Modality::Text][0].model, "openai/gpt-6-luna");
    }

    #[test]
    fn another_endpoint_is_left_alone() {
        let mut config = config_from_crumb_2_0();
        config
            .providers
            .get_mut("pollinations")
            .expect("provider")
            .base_url = "https://models.example.com/v1".to_owned();
        let before = config.clone();
        refresh_bundled_models(&mut config);
        assert_eq!(config, before);
    }

    #[test]
    fn step_limits_match_the_runtime_defaults() {
        let policy = json(include_str!("../assets/model-policy.json"));
        let limits = serde_json::to_value(AgentLimits::default()).expect("limits");
        for (name, value) in policy["step_limits"].as_object().expect("step limits") {
            assert_eq!(&limits[name], value, "{name}");
        }
    }
}
