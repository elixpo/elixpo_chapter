//! Image and audio attachments for `crumb exec --attach` and ACP: typed by
//! content, size-limited, and kept in the workspace so a session holds a
//! path, never the bytes.

use std::io::Read as _;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use crumb_agent::{AgentConfig, HarnessConfig, Modality, ModelRoute, ProviderProtocol};
use sha2::{Digest, Sha256};

/// Per file. There is no limit on how many files a request has.
pub(crate) const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;
/// Backstop on one request's media, so it cannot exhaust memory.
pub(crate) const MAX_REQUEST_MEDIA_BYTES: usize = 50 * 1024 * 1024;
/// Where attached audio is kept; only audio from here is sent to a model.
pub(crate) const AUDIO_DIR: &str = ".crumb/artifacts/audio/";

/// The media type, file extension and input kind of `data`, from its bytes.
pub(crate) fn sniff(data: &[u8]) -> Option<(&'static str, &'static str, Modality)> {
    let riff = |form: &[u8]| data.starts_with(b"RIFF") && data.get(8..12) == Some(form);
    let image = |media_type, extension| Some((media_type, extension, Modality::Image));
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        image("image/png", "png")
    } else if data.starts_with(&[0xff, 0xd8, 0xff]) {
        image("image/jpeg", "jpg")
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        image("image/gif", "gif")
    } else if riff(b"WEBP") {
        image("image/webp", "webp")
    } else if riff(b"WAVE") {
        Some(("audio/wav", "wav", Modality::Audio))
    } else if data.starts_with(b"ID3")
        // An MPEG layer III frame header.
        || matches!(data, [0xff, second, ..] if second & 0xe6 == 0xe2)
    {
        Some(("audio/mpeg", "mp3", Modality::Audio))
    } else {
        None
    }
}

/// Keeps `data` as a workspace artifact and returns its kind and the
/// `@file:` reference that sends it with a request.
pub(crate) fn save(workspace: &Path, data: &[u8]) -> Result<(Modality, String)> {
    if data.len() > MAX_ATTACHMENT_BYTES {
        bail!("an attachment can be at most {MAX_ATTACHMENT_BYTES} bytes");
    }
    let (_, extension, kind) = sniff(data).context(
        "attachment is not a supported image (PNG, JPEG, GIF, WebP) or audio (WAV, MP3) file",
    )?;
    let digest = format!("{:x}", Sha256::digest(data));
    let directory = if kind == Modality::Audio {
        AUDIO_DIR
    } else {
        ".crumb/artifacts/images/"
    };
    let relative = PathBuf::from(format!("{directory}sha256-{digest}.{extension}"));
    crate::persist_paste_artifact(workspace, &relative, data)?;
    Ok((kind, format!("@file:{}", relative.display())))
}

/// Adds an attachment's reference to a request.
pub(crate) fn append_reference(request: &mut String, reference: &str) {
    if !request.is_empty() {
        request.push(' ');
    }
    request.push_str(reference);
}

/// `request` with each `--attach` file added to it.
pub(crate) fn attach_files(workspace: &Path, request: &str, files: &[PathBuf]) -> Result<String> {
    let mut request = request.to_owned();
    for file in files {
        let (_, reference) = read_file(&workspace.join(file))
            .and_then(|data| save(workspace, &data))
            .with_context(|| format!("cannot attach `{}`", file.display()))?;
        append_reference(&mut request, &reference);
    }
    Ok(request)
}

/// `exec` with its `--attach` files added to the request.
pub(crate) fn attach_to_exec(
    exec: &crate::ExecRequest,
    workspace: &Path,
    config: &AgentConfig,
) -> Result<crate::ExecRequest> {
    let mut exec = exec.clone();
    if !exec.attach.is_empty() {
        require_native(config)?;
        exec.request = attach_files(workspace, &exec.request, &exec.attach)?;
    }
    Ok(exec)
}

/// Reads a regular file, stopping one byte past the size limit.
fn read_file(path: &Path) -> Result<Vec<u8>> {
    if !std::fs::metadata(path)?.is_file() {
        bail!("not a regular file");
    }
    let mut data = Vec::new();
    std::fs::File::open(path)?
        .take(MAX_ATTACHMENT_BYTES as u64 + 1)
        .read_to_end(&mut data)?;
    Ok(data)
}

/// Only Crumb's own harness sends attachments to the model.
pub(crate) fn require_native(config: &AgentConfig) -> Result<()> {
    if !matches!(config.harness, Some(HarnessConfig::Native)) {
        bail!("image and audio attachments need Crumb's native harness");
    }
    Ok(())
}

/// Whether the route's model takes `kind`. The inputs declared for the model
/// and its provider decide; with none declared, images are tried, as
/// `/attach` always has, and audio only goes to models known to hear it.
fn accepts(config: &AgentConfig, route: &ModelRoute, kind: Modality) -> bool {
    if let Some(provider) = config.providers.get(&route.provider) {
        if kind == Modality::Audio && provider.protocol != ProviderProtocol::OpenAiCompletions {
            return false;
        }
        let model = provider.models.iter().find(|model| model.id == route.model);
        let mut declared = model
            .into_iter()
            .flat_map(|model| &model.input)
            .chain(&provider.default_input)
            .peekable();
        if declared.peek().is_some() {
            return declared.any(|input| *input == kind);
        }
    }
    // Pollinations, or a launcher's endpoint passing its model names through.
    let known = route.provider == "pollinations" || route.provider == crate::EXEC_PROVIDER_ID;
    if kind == Modality::Audio {
        known
            && matches!(
                route.model.as_str(),
                "openai-audio" | "openai-audio-large" | "gemini" | "gemini-fast" | "gemini-large"
            )
    } else {
        !(known && route.model.starts_with("openai-audio"))
    }
}

/// Whether the configured models take images and audio, for ACP to advertise.
pub(crate) fn prompt_inputs(config: &AgentConfig) -> (bool, bool) {
    if require_native(config).is_err() {
        return (false, false);
    }
    let text = crate::selected_text_route(config);
    let vision = config
        .active_model_pack
        .as_ref()
        .and_then(|id| config.model_packs.get(id))
        .map(|pack| &pack.vision)
        .or(text);
    (
        vision.is_some_and(|route| accepts(config, route, Modality::Image)),
        text.is_some_and(|route| accepts(config, route, Modality::Audio)),
    )
}

/// Fails, naming a model that would work, when the route's model does not
/// take `kind`.
pub(crate) fn check_model(config: &AgentConfig, route: &ModelRoute, kind: Modality) -> Result<()> {
    if accepts(config, route, kind) {
        return Ok(());
    }
    let (name, fallback) = if kind == Modality::Audio {
        ("audio", "pollinations/openai-audio")
    } else {
        ("image", "pollinations/openai")
    };
    let other = config
        .providers
        .iter()
        .flat_map(|(id, provider)| {
            provider
                .models
                .iter()
                .filter(move |model| model.input.contains(&kind))
                .map(move |model| ModelRoute {
                    provider: id.clone(),
                    model: model.id.clone(),
                    reasoning_effort: None,
                })
        })
        .find(|candidate| accepts(config, candidate, kind))
        .map_or_else(
            || fallback.to_owned(),
            |candidate| format!("{}/{}", candidate.provider, candidate.model),
        );
    bail!(
        "`{}/{}` does not accept {name} input; choose a model that does, such as `{other}`",
        route.provider,
        route.model
    )
}
