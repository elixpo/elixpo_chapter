//! The model combination that belongs to one session.
//!
//! It holds only provider and model names, never endpoints or credentials, so
//! a session can choose among configured providers but cannot add one.

use std::collections::BTreeMap;

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};

use crate::config::{AgentConfig, Modality, ModelPack, ModelRoute};

/// What one session uses, independent of the project's saved choice.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct SessionModels {
    pub pack: Option<SessionPack>,
    pub routes: BTreeMap<Modality, Vec<ModelRoute>>,
    pub reasoning_effort: Option<String>,
}

/// The active pack, copied so later edits elsewhere do not change the session.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct SessionPack {
    pub id: String,
    pub roles: ModelPack,
}

impl SessionModels {
    /// The selection `config` would use now.
    #[must_use]
    pub fn of(config: &AgentConfig) -> Self {
        let pack = config.active_model_pack.as_ref().and_then(|id| {
            config.model_packs.get(id).map(|roles| SessionPack {
                id: id.clone(),
                roles: roles.clone(),
            })
        });
        Self {
            pack,
            routes: config.models.clone(),
            reasoning_effort: config.reasoning_effort.clone(),
        }
    }

    fn selected(&self) -> impl Iterator<Item = &ModelRoute> {
        let pack = self.pack.iter().flat_map(|pack| {
            let roles = &pack.roles;
            [
                Some(&roles.router),
                Some(&roles.coder),
                Some(&roles.vision),
                Some(&roles.image_generation),
                roles.voice.as_ref(),
                roles.transcription.as_ref(),
                roles.text_to_speech.as_ref(),
            ]
            .into_iter()
            .flatten()
        });
        self.routes.values().flatten().chain(pack)
    }

    /// Puts this selection over `config`, leaving it unchanged on failure.
    ///
    /// # Errors
    ///
    /// Returns an error when a provider or model is no longer configured.
    /// Nothing is substituted.
    pub fn apply(&self, config: &mut AgentConfig) -> Result<()> {
        // Some providers are served outside `providers`; keep those the
        // project already routes to.
        let known = |provider: &str| {
            config.providers.contains_key(provider)
                || config
                    .models
                    .values()
                    .flatten()
                    .any(|route| route.provider == provider)
        };
        if let Some(route) = self.selected().find(|route| !known(&route.provider)) {
            bail!(
                "this session uses `{}/{}`, but provider `{}` is not configured",
                route.provider,
                route.model,
                route.provider
            );
        }
        let mut updated = config.clone();
        if let Some(pack) = &self.pack {
            updated
                .model_packs
                .insert(pack.id.clone(), pack.roles.clone());
        }
        updated.active_model_pack = self.pack.as_ref().map(|pack| pack.id.clone());
        updated.models.extend(self.routes.clone());
        updated.reasoning_effort.clone_from(&self.reasoning_effort);
        updated.validate()?;
        *config = updated;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::SessionModels;
    use crate::config::{
        AgentConfig, AgentMode, Modality, ModelRoute, ProviderConfig, ProviderModel,
        ProviderProtocol,
    };
    use crate::session::{
        AgentSession, SessionId, SessionJournal, session_models, set_session_label,
        set_session_models,
    };

    fn config(provider: &str, model: &str) -> AgentConfig {
        let mut config = AgentConfig::default();
        let mut entry = ProviderConfig::new(
            provider,
            ProviderProtocol::OpenAiCompletions,
            "http://localhost:1/v1",
        );
        entry.models = vec![ProviderModel::new(model)];
        config.providers.insert(provider.to_owned(), entry);
        config.models.insert(
            Modality::Text,
            vec![ModelRoute {
                provider: provider.to_owned(),
                model: model.to_owned(),
                reasoning_effort: None,
            }],
        );
        config
    }

    #[test]
    fn a_session_keeps_its_own_combination() {
        let other = config("second", "b");
        let mut project = config("first", "a");
        project
            .providers
            .insert("second".to_owned(), other.providers["second"].clone());

        SessionModels::of(&other)
            .apply(&mut project)
            .expect("both providers are configured");

        assert_eq!(project.models[&Modality::Text][0].model, "b");
    }

    #[test]
    fn a_missing_provider_is_an_error_and_changes_nothing() {
        let selection = SessionModels::of(&config("gone", "b"));
        let mut project = config("first", "a");
        let before = project.clone();

        let error = selection.apply(&mut project).expect_err("unknown provider");

        assert!(error.to_string().contains("`gone` is not configured"));
        assert_eq!(project, before);
    }

    #[test]
    fn the_combination_is_saved_with_the_session() {
        let directory = tempfile::tempdir().expect("temporary directory");
        let root = directory.path().to_path_buf();
        let id = SessionId::new("session_models").expect("valid ID");
        let journal = SessionJournal::open(&root, &id).expect("journal");
        AgentSession::start(id.clone(), AgentMode::Auto, root.clone(), journal)
            .expect("session starts");
        assert_eq!(session_models(&root, id.as_str()).expect("read"), None);
        let selection = SessionModels::of(&config("first", "a"));

        set_session_models(&root, id.as_str(), &selection).expect("saved");
        set_session_label(&root, id.as_str(), "kept").expect("labelled");

        assert_eq!(
            session_models(&root, id.as_str()).expect("read"),
            Some(selection)
        );
    }
}
