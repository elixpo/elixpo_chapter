//! The whole bot in one loop, shared by `crumb discord serve` and the
//! interactive shell's background job: the Gateway client, the inbound
//! service (mentions, DMs, `/ask`, `/summarize`, draft buttons, rules and
//! digests) on its own thread, and the turn worker behind it.
//!
//! ```text
//! Gateway ─▶ Update ─▶ on_update (log line or shell notice)
//!               └─ Event::Raw ─▶ events::parse_dispatch ─▶ InboundService ─▶ worker
//! ```

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;

use anyhow::{Result, bail};
use tokio::sync::{mpsc as tokio_mpsc, watch};

use super::BotToken;
use super::bridge::{AuditLog, RestBridge};
use super::config::DiscordConfig;
use super::gateway::{self, ChannelObserver, Event, Update};
use super::instance_lock::InstanceLock;
use crate::discord_inbound::drafts::DraftStore;
use crate::discord_inbound::events::{InboundEvent, parse_dispatch};
use crate::discord_inbound::ports::{
    CommandRegistry, OwnerOnly, ProjectConfig, RouteDecision, SystemClock,
};
use crate::discord_inbound::runner::{CrumbAgentTurns, TurnRequest, TurnRunner};
use crate::discord_inbound::{
    BotIdentity, InboundParts, InboundService, Notify, app_commands, serve,
};
use crate::discord_rules::persist::ledger_path;

/// Where the bot keeps its project state: the folder holding the
/// `.crumb/discord.json` found from `start` upwards, else `start`.
pub(crate) struct Project {
    pub(crate) root: PathBuf,
    pub(crate) crumb_dir: PathBuf,
}

impl Project {
    pub(crate) fn find(start: &Path) -> Self {
        let crumb_dir = DiscordConfig::find(start)
            .ok()
            .flatten()
            .map_or_else(|| start.join(".crumb"), |(_, crumb)| crumb);
        let root = crumb_dir
            .parent()
            .map_or_else(|| start.to_path_buf(), Path::to_path_buf);
        Self { root, crumb_dir }
    }

    /// The pending drafts of this project.
    pub(crate) fn drafts(&self) -> DraftStore {
        DraftStore::in_workspace(&self.root)
    }
}

/// Stands in when the owner's agent config cannot be loaded: every turn
/// fails, so nothing is drafted or posted.
struct Unavailable(String);

impl TurnRunner for Unavailable {
    fn run(&mut self, _request: &TurnRequest) -> Result<String> {
        bail!("Crumb cannot run turns here: {}", self.0)
    }
}

/// Builds the inbound service for `project`. `router` decides about people
/// the owner does not serve: [`OwnerOnly`], or the relay's router when
/// `discord.relay` is on.
pub(crate) fn inbound_service(
    bridge: &Arc<RestBridge>,
    start: &Path,
    project: &Project,
    router: Arc<dyn RouteDecision>,
    notify: Notify,
) -> InboundService {
    // The owner from the Developer Portal; `owner_id` in the file wins.
    let owner = bridge.application_owner_id().unwrap_or_default();
    InboundService::new(
        InboundParts {
            channel: bridge.clone(),
            reader: bridge.clone(),
            config: Arc::new(ProjectConfig::new(start)),
            audit: Arc::new(AuditLog::new(project.crumb_dir.clone())),
            clock: Arc::new(SystemClock),
            store: project.drafts(),
            router,
            notify,
            ledger: ledger_path(&project.root),
        },
        BotIdentity {
            owner,
            ..BotIdentity::default()
        },
    )
}

/// Registers `/ask` and `/summarize` once per process, when READY names the
/// application.
fn register_commands_once(bridge: &Arc<RestBridge>, application_id: &str, notify: &Notify) {
    static REGISTERED: AtomicBool = AtomicBool::new(false);
    if REGISTERED.swap(true, Ordering::SeqCst) {
        return;
    }
    let bridge = Arc::clone(bridge);
    let notify = Arc::clone(notify);
    let application_id = application_id.to_owned();
    let spawned = thread::Builder::new()
        .name("crumb-discord-commands".to_owned())
        .spawn(move || {
            let registry: &dyn CommandRegistry = bridge.as_ref();
            if let Err(error) = app_commands::register_global_commands(registry, &application_id) {
                REGISTERED.store(false, Ordering::SeqCst);
                notify(&format!(
                    "Discord: could not register /ask and /summarize: {error:#}"
                ));
            }
        });
    drop(spawned);
}

/// Runs the bot until `stop` fires (`Ok`) or Discord refuses it for good
/// (`Err` with the reason). `on_update` sees every Gateway update, for the
/// `serve` log or the shell's notices; `notify` shows the owner what the
/// inbound service has to say. `instance` is this token's
/// [`InstanceLock`]: holding it is what makes this the only running bot, and
/// it is released when `run` returns.
///
/// # Errors
///
/// Returns the reason when the bot cannot start or Discord refuses it.
pub(crate) fn run(
    token: BotToken,
    instance: InstanceLock,
    stop: watch::Receiver<bool>,
    start: &Path,
    mut on_update: impl FnMut(&Update) + Send,
    notify: &Notify,
) -> Result<(), String> {
    let bridge = Arc::new(RestBridge::new(token.clone()).map_err(|error| format!("{error:#}"))?);
    let project = Project::find(start);
    // The relay's bot role (`discord.relay`), stopped when the Gateway ends.
    let (relay_off, relay_watch) = watch::channel(false);
    let (link, relay_task) = crate::discord_relay::shell::bot_role(
        &token,
        start,
        &project.crumb_dir,
        relay_watch,
        crate::discord_relay::shell::notify_report(Arc::clone(notify)),
    )
    .unzip();
    let router: Arc<dyn RouteDecision> = match &link {
        Some(link) => link.router(),
        None => Arc::new(OwnerOnly),
    };
    let service = Arc::new(inbound_service(
        &bridge,
        start,
        &project,
        router,
        Arc::clone(notify),
    ));
    let runner_error = Arc::new(Mutex::new(None::<String>));
    let (events, source) = mpsc::channel::<InboundEvent>();
    let inbound = spawn_inbound(
        Arc::clone(&service),
        project.root.clone(),
        source,
        Arc::clone(notify),
        Arc::clone(&runner_error),
    )?;
    let runtime = super::command::runtime().map_err(|error| format!("{error:#}"))?;
    let result = runtime.block_on(async {
        let (sender, mut updates) = tokio_mpsc::channel(256);
        let client = async {
            let mut observer = ChannelObserver(sender);
            let result = gateway::run(token, stop, &mut observer).await;
            let _ = relay_off.send(true);
            result
        };
        let consume = async {
            while let Some(update) = updates.recv().await {
                if let Some(link) = &link {
                    link.gateway(&update);
                }
                if let Update::Event(Event::Raw(raw)) = &update {
                    if let Some(event) = parse_dispatch(&raw.name, &raw.data) {
                        if let InboundEvent::Ready { application_id, .. } = &event {
                            register_commands_once(&bridge, application_id, notify);
                        }
                        let _ = events.send(event);
                    }
                    continue;
                }
                on_update(&update);
            }
        };
        let relay = async {
            if let Some(task) = relay_task {
                task.await;
            }
        };
        tokio::join!(client, consume, relay).0
    });
    drop(runtime);
    // Closing the channel ends the inbound loop.
    drop(events);
    let _ = inbound.join();
    if let Some(error) = runner_error
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .take()
    {
        notify(&format!("Discord: {error}"));
    }
    drop(instance);
    result.map_err(|fatal| fatal.to_string())
}

/// Runs the inbound service and its turn worker on their own thread until
/// `source` closes. A failure is left in `runner_error`.
fn spawn_inbound(
    service: Arc<InboundService>,
    root: PathBuf,
    mut source: mpsc::Receiver<InboundEvent>,
    notify: Notify,
    runner_error: Arc<Mutex<Option<String>>>,
) -> Result<thread::JoinHandle<()>, String> {
    thread::Builder::new()
        .name("crumb-discord-inbound".to_owned())
        .spawn(move || {
            let result = match CrumbAgentTurns::new(&root) {
                Ok(runner) => serve(&service, &mut source, runner),
                Err(error) => {
                    notify(&format!("Discord: turns are unavailable: {error:#}"));
                    serve(&service, &mut source, Unavailable(format!("{error:#}")))
                }
            };
            if let Err(error) = result {
                *runner_error.lock().unwrap_or_else(PoisonError::into_inner) =
                    Some(format!("{error:#}"));
            }
        })
        .map_err(|error| format!("could not start the inbound thread: {error}"))
}
