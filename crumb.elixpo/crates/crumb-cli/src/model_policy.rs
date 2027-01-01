//! The built-in model routes, read from `assets/model-policy.json`. Other
//! Elixpo apps fetch the same file by release tag.

use std::sync::LazyLock;

use serde::Deserialize;

#[derive(Debug, Deserialize)]
pub(crate) struct ModelPolicy {
    pub(crate) provider: String,
    pub(crate) default_pack: String,
    pub(crate) packs: Vec<PolicyPack>,
    pub(crate) text_to_speech: String,
    pub(crate) routes: PolicyRoutes,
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

#[cfg(test)]
mod tests {
    use crumb_agent::{AgentConfig, AgentLimits};
    use serde_json::Value;

    use super::MODEL_POLICY;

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

    #[test]
    fn step_limits_match_the_runtime_defaults() {
        let policy = json(include_str!("../assets/model-policy.json"));
        let limits = serde_json::to_value(AgentLimits::default()).expect("limits");
        for (name, value) in policy["step_limits"].as_object().expect("step limits") {
            assert_eq!(&limits[name], value, "{name}");
        }
    }
}
