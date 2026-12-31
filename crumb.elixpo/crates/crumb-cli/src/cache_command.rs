//! `/cache`: shows and sets how long the agent's prompt cache is kept.
//!
//! Retention is a provider setting (`cache_retention` in
//! `.crumb/agent.json`), so `/cache long` changes every provider the active
//! text routes use, the same way `/provider set <id> cache-retention long`
//! changes one. What each model actually gets is decided by the provider
//! crate, which knows which models accept cache markers and a longer `ttl`.

use anyhow::{Context, Result, anyhow};
use crumb_agent::{AgentConfig, CacheRetention, ModelRoute, ProviderProtocol};
use crumb_pollinations::{PromptCacheLifetime, prompt_cache_lifetime};

const USAGE: &str = "usage: /cache [short|long|off|default]";

/// A parsed `/cache` command.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum CacheCommand {
    Show,
    /// `None` removes the setting so the provider default applies.
    Set(Option<CacheRetention>),
}

/// Parses `/cache` and its arguments. Returns `None` for other commands.
pub(crate) fn parse(command: &str) -> Option<Result<CacheCommand>> {
    let rest = command.strip_prefix("/cache")?;
    if !(rest.is_empty() || rest.starts_with(' ')) {
        return None;
    }
    Some(match rest.trim() {
        "" => Ok(CacheCommand::Show),
        "short" => Ok(CacheCommand::Set(Some(CacheRetention::Short))),
        "long" => Ok(CacheCommand::Set(Some(CacheRetention::Long))),
        "off" | "none" => Ok(CacheCommand::Set(Some(CacheRetention::None))),
        "default" => Ok(CacheCommand::Set(None)),
        other => Err(anyhow!(
            "unknown cache retention `{other}`; accepted values are short, long, off and default\n{USAGE}"
        )),
    })
}

/// Runs `/cache` in the interactive shell.
pub(crate) fn run(command: &str, context: &mut crate::InputContext<'_>) -> Result<()> {
    let parsed = parse(command).context(USAGE)??;
    match parsed {
        CacheCommand::Show => {
            let config = crate::load_effective_agent_config(context.cwd, context.writer)?;
            let session = context
                .agent_runtime
                .as_ref()
                .and_then(crate::agent_runtime::AgentRuntime::cache_window)
                .map_or_else(
                    || vec!["◇ Nothing from this session is cached yet".to_owned()],
                    |window| window.details(std::time::Instant::now()),
                );
            for line in describe(&config).into_iter().chain(session) {
                writeln!(context.writer, "{line}")?;
            }
        }
        CacheCommand::Set(retention) => {
            let mut changed = Vec::new();
            crate::update_agent_config(context.cwd, |config| {
                changed = set_retention(config, retention)?;
                Ok(())
            })?;
            writeln!(
                context.writer,
                "◆ Prompt cache retention set to {} · {}",
                retention_name(retention),
                changed.join(", ")
            )?;
            writeln!(context.writer, "  It applies from the next request.")?;
        }
    }
    Ok(())
}

/// The text routes an agent turn can use, labelled by role.
fn active_routes(config: &AgentConfig) -> Vec<(&'static str, &ModelRoute)> {
    if let Some(pack) = config
        .active_model_pack
        .as_ref()
        .and_then(|id| config.model_packs.get(id))
    {
        return vec![("router", &pack.router), ("coder", &pack.coder)];
    }
    config
        .models
        .get(&crumb_agent::Modality::Text)
        .and_then(|routes| routes.first())
        .map(|route| vec![("text", route)])
        .unwrap_or_default()
}

/// Sets retention on every provider the active text routes use and returns
/// their ids.
fn set_retention(
    config: &mut AgentConfig,
    retention: Option<CacheRetention>,
) -> Result<Vec<String>> {
    let mut providers = active_routes(config)
        .into_iter()
        .map(|(_, route)| route.provider.clone())
        .collect::<Vec<_>>();
    providers.sort();
    providers.dedup();
    if providers.is_empty() {
        return Err(anyhow!("no text model is configured; see /model"));
    }
    for id in &providers {
        config
            .providers
            .get_mut(id)
            .with_context(|| format!("provider `{id}` is not configured"))?
            .cache_retention = retention;
    }
    Ok(providers)
}

/// Lines `/cache` prints: each active route's provider, retention and what
/// its model gets.
fn describe(config: &AgentConfig) -> Vec<String> {
    let routes = active_routes(config);
    if routes.is_empty() {
        return vec!["◇ No text model is configured; see /model".to_owned()];
    }
    let mut lines = vec!["◆ Prompt cache".to_owned()];
    for (role, route) in routes {
        let provider = config.providers.get(&route.provider);
        let retention = provider.and_then(|provider| provider.cache_retention);
        let effect = match (provider, route_lifetime(config, route)) {
            (None, _) => "provider is not configured",
            (Some(_), Some(PromptCacheLifetime::Unsupported))
                if crate::model_catalog::has_cache_price(config, &route.provider, &route.model) =>
            {
                "cached automatically by the provider"
            }
            (Some(_), Some(lifetime)) => lifetime_text(lifetime),
            (Some(_), None) => "passed to the provider as configured",
        };
        lines.push(format!(
            "  {role:<6} {}/{} · {} · {effect}",
            route.provider,
            route.model,
            retention_name(retention)
        ));
    }
    lines.push(format!("  {USAGE}"));
    lines
}

/// What a native agent turn on `route` gets from the prompt cache. `None`
/// when the provider is missing or uses a protocol whose caching Crumb does
/// not shape.
pub(crate) fn route_lifetime(
    config: &AgentConfig,
    route: &ModelRoute,
) -> Option<PromptCacheLifetime> {
    let provider = config.providers.get(&route.provider)?;
    (provider.protocol == ProviderProtocol::OpenAiCompletions).then(|| {
        prompt_cache_lifetime(
            &route.model,
            provider.cache_retention.unwrap_or(CacheRetention::Short),
        )
    })
}

const fn lifetime_text(lifetime: PromptCacheLifetime) -> &'static str {
    match lifetime {
        PromptCacheLifetime::Unsupported => "this model is not cached",
        PromptCacheLifetime::Off => "caching is off",
        PromptCacheLifetime::Default => "cached for the provider's default time",
        PromptCacheLifetime::OneHour => "cached for up to an hour",
    }
}

const fn retention_name(retention: Option<CacheRetention>) -> &'static str {
    match retention {
        None => "default (short)",
        Some(CacheRetention::None) => "off",
        Some(CacheRetention::Short) => "short",
        Some(CacheRetention::Long) => "long",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crumb_agent::{Modality, ModelPack, ProviderConfig};

    fn route(provider: &str, model: &str) -> ModelRoute {
        ModelRoute {
            provider: provider.to_owned(),
            model: model.to_owned(),
            reasoning_effort: None,
        }
    }

    fn config_with_pack() -> AgentConfig {
        let mut config = AgentConfig::default();
        config.providers.insert(
            "pollinations".to_owned(),
            ProviderConfig::new(
                "Pollinations",
                ProviderProtocol::OpenAiCompletions,
                "https://gen.pollinations.ai/v1",
            ),
        );
        config.model_packs.insert(
            "balanced".to_owned(),
            ModelPack {
                label: "Balanced".to_owned(),
                router: route("pollinations", "nova-fast"),
                vision: route("pollinations", "openai"),
                image_generation: route("pollinations", "flux"),
                coder: route("pollinations", "claude"),
                voice: None,
                transcription: None,
                text_to_speech: None,
            },
        );
        config.active_model_pack = Some("balanced".to_owned());
        config
    }

    #[test]
    fn parses_every_accepted_value() {
        assert_eq!(parse("/cache").unwrap().unwrap(), CacheCommand::Show);
        assert_eq!(
            parse("/cache long").unwrap().unwrap(),
            CacheCommand::Set(Some(CacheRetention::Long))
        );
        assert_eq!(
            parse("/cache  short ").unwrap().unwrap(),
            CacheCommand::Set(Some(CacheRetention::Short))
        );
        for off in ["/cache off", "/cache none"] {
            assert_eq!(
                parse(off).unwrap().unwrap(),
                CacheCommand::Set(Some(CacheRetention::None))
            );
        }
        assert_eq!(
            parse("/cache default").unwrap().unwrap(),
            CacheCommand::Set(None)
        );
        assert!(parse("/cached").is_none());
        assert!(parse("/compact").is_none());
    }

    #[test]
    fn rejects_unknown_values_with_the_accepted_list() {
        let error = parse("/cache forever").unwrap().unwrap_err().to_string();
        assert!(error.contains("short, long, off and default"), "{error}");
    }

    #[test]
    fn set_round_trips_through_the_agent_config() {
        let mut config = config_with_pack();
        let changed = set_retention(&mut config, Some(CacheRetention::Long)).unwrap();
        assert_eq!(changed, ["pollinations"]);

        let json = serde_json::to_string(&config).unwrap();
        let reloaded: AgentConfig = serde_json::from_str(&json).unwrap();
        assert_eq!(
            reloaded.providers["pollinations"].cache_retention,
            Some(CacheRetention::Long)
        );

        let mut config = reloaded;
        set_retention(&mut config, None).unwrap();
        assert_eq!(config.providers["pollinations"].cache_retention, None);
    }

    #[test]
    fn set_without_a_text_model_fails() {
        let mut config = AgentConfig::default();
        config.models.remove(&Modality::Text);
        config.active_model_pack = None;
        assert!(set_retention(&mut config, Some(CacheRetention::Long)).is_err());
    }

    #[test]
    fn describes_what_each_route_gets() {
        let mut config = config_with_pack();
        config
            .providers
            .get_mut("pollinations")
            .unwrap()
            .cache_retention = Some(CacheRetention::Long);
        let lines = describe(&config);
        assert_eq!(lines[0], "◆ Prompt cache");
        assert!(lines[1].starts_with("  router pollinations/nova-fast · long"));
        assert!(lines[1].ends_with("cached for the provider's default time"));
        assert!(lines[2].starts_with("  coder  pollinations/claude · long"));
        assert!(lines[2].ends_with("cached for up to an hour"));
    }
}
