//! One conversation: an agent plus everything the UI derives from its events.
//!
//! Mirrors the `Chat` reducer of `web-client.js` (`onFrame`, `syncEntries`,
//! `refreshState`): the transcript is re-read with `get_entries` after events,
//! streaming messages and running tools live in `live_*` until the persisted
//! transcript catches up, and `get_state` feeds the chrome.

use std::{
	collections::{BTreeMap, HashMap, VecDeque},
	path::PathBuf,
	time::{Duration, Instant},
};

use bevy::prelude::*;
use rabid_agent_rpc::{AgentEvent, AgentHandle, RpcAgent, SpawnOptions};
use rabid_artifacts::ArtifactStore;
use serde_json::{Value, json};

pub type SessionId = u64;

/// Send mode while the agent works (`.seg` in the composer). Esc then Enter
/// steers one message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendMode {
	Steer,
	FollowUp,
	Interrupt,
}

#[derive(Debug, Clone)]
pub struct LiveMsg {
	pub message: Value,
	pub done:    bool,
}

#[derive(Debug, Clone)]
pub struct LiveTool {
	pub name:    String,
	pub args:    Value,
	pub running: bool,
	pub result:  Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToastLevel {
	Info,
	Warn,
	Err,
}

#[derive(Debug)]
enum Pending {
	State,
	Entries {
		since: bool,
	},
	Prompt,
	Commands,
	/// A command whose effect shows in `get_state` (model, thinking level).
	Refresh(&'static str),
	/// `get_available_models` for the model picker.
	Models,
	/// `get_usage_report` for `/usage`.
	Usage,
	/// `chart_table` for a table's chart.
	Chart(u64),
	/// `list_sessions` for `/resume`.
	Sessions {
		all: bool,
	},
	/// `switch_session` from `/resume`.
	Resume,
	/// `abort_and_restore_queue`: stop, and take queued input back.
	AbortRestore,
	/// `remove_queued_message`; `restore` puts the text back in the composer.
	RemoveQueued {
		text:    String,
		restore: bool,
	},
	/// `get_swarm_models` for the swarm panel.
	SwarmModels,
	/// `get_subagents` for the agent hub and the status chip.
	Subagents,
	/// `get_subagent_messages` for the hub's transcript view.
	SubagentMessages(String),
	/// `get_login_providers` for `/login` (or `/logout` when true).
	Providers {
		logout: bool,
	},
	/// A running `login` for this provider (it waits on the browser).
	Login(String),
	/// `get_logout_accounts` for this provider.
	LogoutAccounts(String),
	/// `logout` of one stored credential.
	Logout(String),
	Other(&'static str),
}

/// How long after an event the transcript is re-read (web: 60 ms) and state
/// refreshed (200 ms).
const SYNC_DELAY: Duration = Duration::from_millis(60);
const STATE_DELAY: Duration = Duration::from_millis(200);

/// One model's answer in a swarm run.
#[derive(Clone, Debug, Default)]
pub struct SwarmAnswer {
	pub text:   String,
	/// `streaming`, `done`, `error` or `aborted`.
	pub status: String,
	pub error:  Option<String>,
}

/// The swarm panel (TUI Alt+S): candidate models, the checklist, and the
/// latest run (this host's `swarm_run` or the agent's `swarm` tool).
#[derive(Clone, Debug, Default)]
pub struct Swarm {
	pub open:       bool,
	pub models:     Vec<Value>,
	pub selected:   Vec<String>,
	pub prompt:     String,
	/// `client` or `tool`.
	pub source:     String,
	pub order:      Vec<String>,
	pub answers:    BTreeMap<String, SwarmAnswer>,
	pub running:    bool,
	/// Bumped when the panel's layout changes (models, run start, statuses).
	pub generation: u64,
	/// Bumped on streamed text only.
	pub gen_text:   u64,
}

/// Saved sessions offered by `/resume` (`list_sessions` entries).
pub struct ResumeList {
	pub sessions: Vec<Value>,
	pub current:  Option<String>,
	/// Every project's sessions, not only this directory's.
	pub all:      bool,
}

/// Models offered by the picker, and the session's current `provider/id`.
pub struct ModelPicker {
	pub models:  Vec<Value>,
	pub current: Option<String>,
}

/// A harness `notify` message kept in the transcript.
pub struct Notice {
	/// Id of the last entry when it arrived (`None`: before the first entry).
	pub after: Option<String>,
	pub text:  String,
	pub level: ToastLevel,
	/// A table (`/hotkeys`): monospace and shown whole.
	pub table: bool,
}

pub struct Session {
	pub id:             SessionId,
	pub cwd:            PathBuf,
	/// Git branch and change counts for `cwd` (the TUI's git segment).
	pub git:            Option<crate::vcs::GitStatus>,
	agent:              Box<dyn AgentHandle>,
	pub ready:          bool,
	pub exited:         Option<String>,
	/// Latest `get_state` result.
	pub state:          Value,
	pub entries:        Vec<Value>,
	index:              HashMap<String, usize>,
	pub leaf_id:        Option<String>,
	/// Tool results by tool call id, from the persisted transcript.
	pub results:        HashMap<String, Value>,
	pub live_msgs:      Vec<LiveMsg>,
	pub live_tools:     HashMap<String, LiveTool>,
	pub running:        bool,
	pub compacting:     bool,
	pub retrying:       bool,
	pub queue_steer:    Vec<String>,
	pub queue_follow:   Vec<String>,
	/// Leading steers already sent into the live response: not removable.
	pub live_steered:   usize,
	/// Text to add after the composer's draft (queued messages taken back).
	pub compose_append: Option<String>,
	pub mode:           SendMode,
	pub steer_armed:    bool,
	pub artifacts:      ArtifactStore,
	/// `extension_ui_request` dialogs waiting for an answer, oldest first.
	pub dialogs:        VecDeque<Value>,
	/// Slash command catalogue (`available_commands_update`).
	pub commands:       Vec<Value>,
	/// `setStatus` chips by key.
	pub statuses:       BTreeMap<String, String>,
	/// `notify` messages, shown in the transcript after the entry they followed.
	pub notices:        Vec<Notice>,
	/// Subagent snapshots (`get_subagents`), kept fresh from progress frames.
	pub subagents:      Vec<Value>,
	subagents_inflight: bool,
	subagents_dirty:    bool,
	/// Injected by a UI test script: registry reads do not replace it.
	subagents_pinned:   bool,
	/// The agent hub is open (Alt+A, `/agents`); `Some(id)` shows that
	/// subagent's transcript.
	pub hub:            Option<Option<String>>,
	/// Messages of the subagent shown in the hub, and where to read on from.
	pub hub_messages:   Vec<Value>,
	hub_next_byte:      u64,
	/// Bumped when the hub's data changes.
	pub gen_hub:        u64,
	/// The swarm panel and its latest run.
	pub swarm:          Swarm,
	/// The open `/usage` report (`get_usage_report` data).
	pub usage:          Option<Value>,
	/// Files and images attached to the draft (sent with the next prompt).
	pub attachments:    Vec<crate::attach::Attachment>,
	/// Bumped when `attachments` (or their preparation) changes.
	pub gen_attach:     u64,
	/// `chart_table` answers by table key (taken by `figures`).
	pub chart_results:  Vec<(u64, Option<String>)>,
	/// The `/resume` picker, while open.
	pub resume:         Option<ResumeList>,
	/// The open model picker (`/model`, Alt+M, the model pill).
	pub model_picker:   Option<ModelPicker>,
	/// Text for the composer from a local dialog (history search).
	pub compose:        Option<String>,
	/// Prompts sent and drafts cleared here, newest last (`Up` / `Ctrl+R`).
	sent:               Vec<String>,
	/// Position while walking history with Up/Down, and the draft it started
	/// from.
	history_at:         Option<usize>,
	history_draft:      String,
	/// Full texts behind the `local:history` dialog's one-line options.
	history_full:       Vec<String>,
	/// Option label → value for the open `local:` select dialog (sign-in
	/// providers, accounts).
	local_values:       HashMap<String, String>,
	pub toasts:         Vec<(String, ToastLevel)>,
	/// Last lines of stderr, shown when the agent dies.
	stderr_tail:        VecDeque<String>,
	pending:            HashMap<String, Pending>,
	sync_at:            Option<Instant>,
	state_at:           Option<Instant>,
	syncing:            bool,
	sync_again:         bool,
	/// Bumped when the persisted transcript changes.
	pub gen_transcript: u64,
	/// Bumped when streaming/live tool state changes.
	pub gen_live:       u64,
	/// Bumped when bar/statusline/composer chrome changes.
	pub gen_chrome:     u64,
	/// Bumped when the dialog queue changes.
	pub gen_dialog:     u64,
}

impl Session {
	pub fn spawn(id: SessionId, options: &SpawnOptions) -> std::io::Result<Self> {
		let agent = RpcAgent::spawn(options)?;
		let mut session = Self::with_agent(id, options.cwd.clone(), Box::new(agent));
		session.request(
			json!({"type": "set_ask_dialog", "enabled": true}),
			Pending::Other("set_ask_dialog"),
		);
		session.request(json!({"type": "get_state"}), Pending::State);
		session.request(json!({"type": "get_available_commands"}), Pending::Commands);
		// Lifecycle and progress frames keep the agent hub and its chip live.
		session.request(
			json!({"type": "set_subagent_subscription", "level": "progress"}),
			Pending::Other("set_subagent_subscription"),
		);
		session.request(json!({"type": "get_entries"}), Pending::Entries { since: false });
		session.syncing = true;
		Ok(session)
	}

	pub fn with_agent(id: SessionId, cwd: PathBuf, agent: Box<dyn AgentHandle>) -> Self {
		Self {
			id,
			artifacts: ArtifactStore::new(cwd.clone()),
			cwd,
			git: None,
			agent,
			ready: false,
			exited: None,
			state: Value::Null,
			entries: Vec::new(),
			index: HashMap::new(),
			leaf_id: None,
			results: HashMap::new(),
			live_msgs: Vec::new(),
			live_tools: HashMap::new(),
			running: false,
			compacting: false,
			retrying: false,
			queue_steer: Vec::new(),
			queue_follow: Vec::new(),
			live_steered: 0,
			compose_append: None,
			mode: SendMode::FollowUp,
			steer_armed: false,
			dialogs: VecDeque::new(),
			commands: Vec::new(),
			statuses: BTreeMap::new(),
			notices: Vec::new(),
			compose: None,
			model_picker: None,
			usage: None,
			attachments: Vec::new(),
			gen_attach: 0,
			chart_results: Vec::new(),
			resume: None,
			swarm: Swarm::default(),
			subagents: Vec::new(),
			subagents_inflight: false,
			subagents_dirty: false,
			subagents_pinned: false,
			hub: None,
			hub_messages: Vec::new(),
			hub_next_byte: 0,
			gen_hub: 0,
			sent: Vec::new(),
			history_at: None,
			history_draft: String::new(),
			history_full: Vec::new(),
			local_values: HashMap::new(),
			toasts: Vec::new(),
			stderr_tail: VecDeque::new(),
			pending: HashMap::new(),
			sync_at: None,
			state_at: None,
			syncing: false,
			sync_again: false,
			gen_transcript: 0,
			gen_live: 0,
			gen_chrome: 0,
			gen_dialog: 0,
		}
	}

	pub fn title(&self) -> String {
		self
			.state
			.get("sessionName")
			.and_then(Value::as_str)
			.map(str::to_owned)
			.or_else(|| {
				self
					.cwd
					.file_name()
					.map(|n| n.to_string_lossy().into_owned())
			})
			.unwrap_or_else(|| "session".into())
	}

	pub fn session_file(&self) -> Option<String> {
		self
			.state
			.get("sessionFile")
			.and_then(Value::as_str)
			.map(str::to_owned)
	}

	pub fn busy(&self) -> bool {
		self.running
			|| self
				.state
				.get("isStreaming")
				.and_then(Value::as_bool)
				.unwrap_or(false)
	}

	fn request(&mut self, command: Value, pending: Pending) {
		let id = self.agent.request(command);
		self.pending.insert(id, pending);
	}

	fn queue_sync(&mut self) {
		self
			.sync_at
			.get_or_insert_with(|| Instant::now() + SYNC_DELAY);
	}

	fn queue_state(&mut self) {
		self
			.state_at
			.get_or_insert_with(|| Instant::now() + STATE_DELAY);
	}

	/// Harness messages (`notify`, `notice`, `command_output`) go in the
	/// transcript, after the entry they followed: the MCP mount list at boot
	/// runs to hundreds of tool names.
	pub fn notice(&mut self, text: String, level: ToastLevel) {
		if *crate::trace::ENABLED {
			bevy::log::info!(
				"trace: notice {level:?}: {}",
				text.chars().take(160).collect::<String>()
			);
		}
		self.notices.push(Notice {
			after: self
				.entries
				.last()
				.and_then(|e| e.get("id"))
				.and_then(Value::as_str)
				.map(str::to_owned),
			text,
			level,
			table: false,
		});
		self.gen_transcript += 1;
	}

	/// A monospace notice shown whole (the `/hotkeys` reference).
	pub fn notice_table(&mut self, text: String) {
		self.notice(text, ToastLevel::Info);
		if let Some(last) = self.notices.last_mut() {
			last.table = true;
		}
	}

	fn toast(&mut self, text: impl Into<String>, level: ToastLevel) {
		let text = text.into();
		if *crate::trace::ENABLED {
			bevy::log::info!("trace: toast {level:?}: {}", text.chars().take(160).collect::<String>());
		}
		self.toasts.push((text, level));
	}

	/// Drain agent events and run due refreshes. Call once per frame.
	pub fn pump(&mut self) {
		for _ in 0..512 {
			let Some(event) = self.agent.try_event() else {
				break;
			};
			self.on_event(event);
		}
		let now = Instant::now();
		if self.sync_at.is_some_and(|t| t <= now) {
			self.sync_at = None;
			self.sync_entries(false);
		}
		if self.state_at.is_some_and(|t| t <= now) {
			self.state_at = None;
			self.request(json!({"type": "get_state"}), Pending::State);
		}
	}

	fn sync_entries(&mut self, full: bool) {
		if self.syncing {
			self.sync_again = true;
			return;
		}
		self.syncing = true;
		let since = if full {
			None
		} else {
			self.entries.last().and_then(|e| e.get("id")).cloned()
		};
		match since {
			Some(since) => self
				.request(json!({"type": "get_entries", "since": since}), Pending::Entries {
					since: true,
				}),
			None => self.request(json!({"type": "get_entries"}), Pending::Entries { since: false }),
		}
	}

	fn on_event(&mut self, event: AgentEvent) {
		match event {
			AgentEvent::Ready(_) => {
				self.ready = true;
				self.gen_chrome += 1;
			},
			AgentEvent::Response { id, success, data, error } => {
				self.on_response(&id, success, data, error)
			},
			AgentEvent::Frame(frame) => self.on_frame(&frame),
			AgentEvent::Stderr(line) => {
				self.stderr_tail.push_back(line);
				if self.stderr_tail.len() > 20 {
					self.stderr_tail.pop_front();
				}
			},
			AgentEvent::Exited { reason, .. } => {
				if self.exited.is_none() {
					let tail: Vec<_> = self
						.stderr_tail
						.iter()
						.rev()
						.take(3)
						.rev()
						.cloned()
						.collect();
					let detail = if tail.is_empty() {
						reason
					} else {
						format!("{reason}: {}", tail.join(" "))
					};
					self.toast(detail.clone(), ToastLevel::Err);
					self.exited = Some(detail);
					self.running = false;
					self.gen_chrome += 1;
					self.gen_live += 1;
				}
			},
		}
	}

	fn on_response(&mut self, id: &str, success: bool, data: Value, error: Option<String>) {
		let Some(pending) = self.pending.remove(id) else {
			return;
		};
		match pending {
			Pending::State if success => {
				self.running = data
					.get("isStreaming")
					.and_then(Value::as_bool)
					.unwrap_or(false);
				self.compacting = data
					.get("isCompacting")
					.and_then(Value::as_bool)
					.unwrap_or(false);
				if let Some(q) = data.get("queuedMessages") {
					self.queue_steer = strings(q.get("steering"));
					self.queue_follow = strings(q.get("followUp"));
					self.live_steered =
						q.get("liveSteered").and_then(Value::as_u64).unwrap_or(0) as usize;
				}
				self.state = data;
				self.gen_chrome += 1;
			},
			Pending::Entries { since } => {
				self.syncing = false;
				if !success {
					if since {
						// `unknown_since`: the transcript was rewritten (compaction,
						// branch); read it whole.
						self.entries.clear();
						self.index.clear();
						self.results.clear();
						self.sync_entries(true);
					} else {
						self.toast(
							format!("Transcript sync failed: {}", error.unwrap_or_default()),
							ToastLevel::Err,
						);
					}
					return;
				}
				if !since {
					self.entries.clear();
					self.index.clear();
					self.results.clear();
				}
				let fresh = data
					.get("entries")
					.and_then(Value::as_array)
					.cloned()
					.unwrap_or_default();
				let first_load = self.entries.is_empty();
				let before = self.entries.len();
				for entry in fresh {
					let Some(id) = entry.get("id").and_then(Value::as_str).map(str::to_owned) else {
						continue;
					};
					if self.index.contains_key(&id) {
						continue;
					}
					if let Some(message) = entry.get("message")
						&& message.get("role").and_then(Value::as_str) == Some("toolResult")
						&& let Some(call) = message.get("toolCallId").and_then(Value::as_str)
					{
						self.results.insert(call.to_owned(), message.clone());
					}
					self.index.insert(id, self.entries.len());
					self.entries.push(entry);
				}
				if first_load {
					self.artifacts.load_entries(&self.entries);
				}
				let leaf = data
					.get("leafId")
					.and_then(Value::as_str)
					.map(str::to_owned);
				// An empty `since` read changes nothing on screen: skip the
				// rebuild, so clicks on transcript controls are not
				// lost to it.
				if !since || self.entries.len() != before || leaf != self.leaf_id {
					self.gen_transcript += 1;
				}
				self.leaf_id = leaf;
				let live_before = (self.live_msgs.len(), self.live_tools.len());
				self.live_msgs.retain(|m| !m.done);
				let results = &self.results;
				self.live_tools.retain(|id, _| !results.contains_key(id));
				if (self.live_msgs.len(), self.live_tools.len()) != live_before {
					self.gen_live += 1;
				}
				if self.sync_again {
					self.sync_again = false;
					self.sync_entries(false);
				}
			},
			Pending::Refresh(_) if success => self.queue_state(),
			Pending::Refresh(what) => {
				self.toast(format!("{what}: {}", error.unwrap_or_default()), ToastLevel::Err);
			},
			Pending::Models if success => self.open_model_picker(&data),
			Pending::Models => {
				self.toast(format!("Models: {}", error.unwrap_or_default()), ToastLevel::Err);
			},
			Pending::Subagents => {
				self.subagents_inflight = false;
				if success && !self.subagents_pinned {
					let list = data
						.get("subagents")
						.and_then(Value::as_array)
						.cloned()
						.unwrap_or_default();
					if list != self.subagents {
						self.subagents = list;
						self.gen_hub += 1;
						self.gen_chrome += 1;
					}
				}
				if std::mem::take(&mut self.subagents_dirty) {
					self.refresh_subagents();
				}
			},
			Pending::SubagentMessages(id) if success => {
				if self.hub.as_ref().and_then(|h| h.as_deref()) == Some(id.as_str()) {
					if data.get("reset").and_then(Value::as_bool) == Some(true) {
						self.hub_messages.clear();
					}
					let messages = data
						.get("messages")
						.and_then(Value::as_array)
						.cloned()
						.unwrap_or_default();
					if !messages.is_empty() {
						self.hub_messages.extend(messages);
						self.gen_hub += 1;
					}
					self.hub_next_byte = data
						.get("nextByte")
						.and_then(Value::as_u64)
						.unwrap_or(self.hub_next_byte);
				}
			},
			Pending::SubagentMessages(_) => {},
			Pending::SwarmModels if success => {
				self.swarm.models = data
					.get("models")
					.and_then(Value::as_array)
					.cloned()
					.unwrap_or_default();
				if self.swarm.selected.is_empty()
					&& let Some(preferred) = data.get("preferred").and_then(Value::as_str)
				{
					self.swarm.selected = vec![preferred.to_owned()];
				}
				self.swarm.generation += 1;
			},
			Pending::SwarmModels => {
				self.toast(format!("Swarm: {}", error.unwrap_or_default()), ToastLevel::Err)
			},
			Pending::AbortRestore if success => {
				let texts: Vec<String> = ["steering", "followUp"]
					.iter()
					.flat_map(|q| {
						data
							.get(*q)
							.and_then(Value::as_array)
							.cloned()
							.unwrap_or_default()
					})
					.filter_map(|m| m.get("text").and_then(Value::as_str).map(str::to_owned))
					.filter(|t| !t.trim().is_empty())
					.collect();
				if !texts.is_empty() {
					let n = texts.len();
					self.restore_to_composer(&texts.join("\n\n"));
					self.flash(
						format!(
							"Stopped · {n} queued message{} back in the composer",
							if n == 1 { "" } else { "s" }
						),
						ToastLevel::Info,
					);
				}
				self.queue_state();
			},
			// Older harness without the command: a plain abort.
			Pending::AbortRestore => self.request(json!({"type": "abort"}), Pending::Other("abort")),
			Pending::RemoveQueued { text, restore } if success => {
				if data.get("removed").and_then(Value::as_bool) == Some(true) {
					if restore {
						self.restore_to_composer(&text);
					}
				} else {
					self.flash("Already sent: it can no longer be removed", ToastLevel::Warn);
				}
				self.queue_state();
			},
			Pending::RemoveQueued { .. } => {
				self.toast(format!("Queue: {}", error.unwrap_or_default()), ToastLevel::Err);
				self.queue_state();
			},
			Pending::Chart(key) => {
				let svg = if success {
					data.get("svg").and_then(Value::as_str).map(str::to_owned)
				} else {
					None
				};
				self.chart_results.push((key, svg));
			},
			Pending::Sessions { all } if success => {
				self.resume = Some(ResumeList {
					sessions: data
						.get("sessions")
						.and_then(Value::as_array)
						.cloned()
						.unwrap_or_default(),
					current: data
						.get("current")
						.and_then(Value::as_str)
						.map(str::to_owned),
					all,
				});
				self.gen_dialog += 1;
			},
			Pending::Sessions { .. } => {
				self.toast(format!("Resume: {}", error.unwrap_or_default()), ToastLevel::Err)
			},
			Pending::Resume if success => {
				if data.get("cancelled").and_then(Value::as_bool) == Some(true) {
					self.flash("Resume cancelled", ToastLevel::Warn);
					return;
				}
				// A different transcript: read it whole, and the new state.
				self.entries.clear();
				self.index.clear();
				self.results.clear();
				self.subagents.clear();
				self.sync_entries(true);
				self.request(json!({"type": "get_state"}), Pending::State);
				self.flash("Resumed", ToastLevel::Info);
			},
			Pending::Resume => {
				self.toast(format!("Resume failed: {}", error.unwrap_or_default()), ToastLevel::Err)
			},
			Pending::Usage if success => {
				self.usage = Some(data);
				self.gen_dialog += 1;
			},
			Pending::Usage => {
				self.toast(format!("Usage: {}", error.unwrap_or_default()), ToastLevel::Err)
			},
			Pending::Providers { logout } if success => self.open_providers(&data, logout),
			Pending::Login(provider) if success => {
				self.notice(
					format!("Signed in to {provider}. Its models are in the model picker."),
					ToastLevel::Info,
				);
				self.queue_state();
				self.pick_model();
			},
			Pending::Login(provider) => {
				self.toast(
					format!("Sign-in to {provider} failed: {}", error.unwrap_or_default()),
					ToastLevel::Err,
				);
			},
			Pending::LogoutAccounts(provider) if success => self.open_accounts(&provider, &data),
			Pending::Logout(provider) if success => {
				self.notice(format!("Signed out of {provider}."), ToastLevel::Info);
				self.queue_state();
			},
			Pending::Providers { .. } | Pending::LogoutAccounts(_) | Pending::Logout(_) => {
				self.toast(format!("Sign-in: {}", error.unwrap_or_default()), ToastLevel::Err);
			},
			Pending::Commands if success => {
				self.commands = data
					.get("commands")
					.and_then(Value::as_array)
					.cloned()
					.unwrap_or_default();
			},
			Pending::Prompt if !success => {
				self.toast(error.unwrap_or_else(|| "prompt failed".into()), ToastLevel::Err);
			},
			Pending::Other(what) if !success => {
				if !matches!(what, "set_ask_dialog" | "set_subagent_subscription") {
					self.toast(format!("{what}: {}", error.unwrap_or_default()), ToastLevel::Err);
				}
			},
			_ => {},
		}
	}

	fn on_frame(&mut self, f: &Value) {
		let kind = f.get("type").and_then(Value::as_str).unwrap_or_default();
		match kind {
			"swarm_event" => self.on_swarm_event(f),
			"subagent_lifecycle" | "subagent_progress" => {
				self.refresh_subagents();
				if let Some(Some(id)) = self.hub.clone() {
					self.read_subagent(&id);
				}
			},
			"agent_start" => {
				self.running = true;
				self.gen_chrome += 1;
			},
			"agent_end" => {
				self.running = false;
				self.retrying = false;
				self.live_tools.clear();
				self.queue_sync();
				self.queue_state();
				self.gen_chrome += 1;
				self.gen_live += 1;
			},
			"message_start" => {
				let message = f.get("message").cloned().unwrap_or(Value::Null);
				if role(&message) != Some("toolResult") {
					self.live_msgs.push(LiveMsg { message, done: false });
					self.gen_live += 1;
				}
			},
			"message_update" => {
				let message = f.get("message").cloned().unwrap_or(Value::Null);
				let r = role(&message).map(str::to_owned);
				if let Some(item) = self
					.live_msgs
					.iter_mut()
					.rev()
					.find(|m| !m.done && role(&m.message) == r.as_deref())
				{
					item.message = message;
				} else if r.as_deref() == Some("assistant") {
					self.live_msgs.push(LiveMsg { message, done: false });
				}
				self.queue_state();
				self.gen_live += 1;
			},
			"message_end" => {
				let message = f.get("message").cloned().unwrap_or(Value::Null);
				let r = role(&message).map(str::to_owned);
				if let Some(item) = self
					.live_msgs
					.iter_mut()
					.rev()
					.find(|m| !m.done && role(&m.message) == r.as_deref())
				{
					item.message = message;
					item.done = true;
				}
				self.queue_sync();
				self.gen_live += 1;
			},
			"tool_execution_start" => {
				let id = str_of(f, "toolCallId");
				let name = str_of(f, "toolName");
				let args = f.get("args").cloned().unwrap_or(Value::Null);
				self.artifacts.on_tool_start(&id, &name, &args);
				self
					.live_tools
					.insert(id, LiveTool { name, args, running: true, result: None });
				self.gen_live += 1;
			},
			"tool_execution_update" => {
				let id = str_of(f, "toolCallId");
				let tool = self.live_tools.entry(id).or_insert_with(|| LiveTool {
					name:    str_of(f, "toolName"),
					args:    f.get("args").cloned().unwrap_or(Value::Null),
					running: true,
					result:  None,
				});
				tool.result = f.get("partialResult").cloned();
				self.gen_live += 1;
			},
			"tool_execution_end" => {
				let id = str_of(f, "toolCallId");
				let name = str_of(f, "toolName");
				let is_error = f.get("isError").and_then(Value::as_bool).unwrap_or(false);
				let mut result = f.get("result").cloned().unwrap_or(json!({}));
				self.artifacts.on_tool_end(&id, &name, &result, is_error);
				if let Value::Object(map) = &mut result {
					map.insert("isError".into(), Value::Bool(is_error));
				}
				let tool = self.live_tools.entry(id).or_insert_with(|| LiveTool {
					name:    name.clone(),
					args:    Value::Null,
					running: true,
					result:  None,
				});
				tool.running = false;
				tool.result = Some(result);
				self.queue_sync();
				if name == "todo" {
					self.queue_state();
				}
				self.gen_live += 1;
			},
			"queue_update" => {
				self.queue_steer = strings(f.get("steering"));
				self.queue_follow = strings(f.get("followUp"));
				self.live_steered = f.get("liveSteered").and_then(Value::as_u64).unwrap_or(0) as usize;
				self.gen_chrome += 1;
			},
			"auto_compaction_start" => {
				self.compacting = true;
				self.gen_chrome += 1;
			},
			"auto_compaction_end" => {
				self.compacting = false;
				self.queue_sync();
				self.gen_chrome += 1;
			},
			"auto_retry_start" => {
				self.retrying = true;
				self.gen_chrome += 1;
			},
			"auto_retry_end" => {
				self.retrying = false;
				self.gen_chrome += 1;
			},
			"model_changed"
			| "thinking_level_changed"
			| "goal_updated"
			| "config_update"
			| "session_info_update"
			| "todo_auto_clear" => self.queue_state(),
			"notice" => {
				let text = f
					.get("message")
					.or_else(|| f.get("text"))
					.and_then(Value::as_str)
					.unwrap_or(kind);
				let level = match f.get("level").and_then(Value::as_str) {
					Some("error") => ToastLevel::Err,
					Some("warning" | "warn") => ToastLevel::Warn,
					_ => ToastLevel::Info,
				};
				self.notice(text.to_owned(), level);
			},
			"command_output" => {
				if let Some(text) = f
					.get("output")
					.or_else(|| f.get("text"))
					.and_then(Value::as_str)
				{
					self.notice(text.to_owned(), ToastLevel::Info);
				}
				self.queue_sync();
			},
			"available_commands_update" => {
				self.commands = f
					.get("commands")
					.and_then(Value::as_array)
					.cloned()
					.unwrap_or_default();
			},
			"extension_ui_request" => self.on_ui_request(f),
			_ => {},
		}
	}

	fn on_ui_request(&mut self, f: &Value) {
		match f.get("method").and_then(Value::as_str).unwrap_or_default() {
			"select" | "confirm" | "input" | "editor" | "ask" => {
				self.dialogs.push_back(f.clone());
				self.gen_dialog += 1;
			},
			"cancel" => {
				let target = f.get("targetId").and_then(Value::as_str);
				self
					.dialogs
					.retain(|d| d.get("id").and_then(Value::as_str) != target);
				self.gen_dialog += 1;
			},
			"notify" => {
				let text = f
					.get("message")
					.and_then(Value::as_str)
					.unwrap_or_default()
					.to_owned();
				let level = match f
					.get("notifyType")
					.or_else(|| f.get("level"))
					.and_then(Value::as_str)
				{
					Some("error") => ToastLevel::Err,
					Some("warning") => ToastLevel::Warn,
					_ => ToastLevel::Info,
				};
				self.notice(text, level);
			},
			"setStatus" => {
				let key = str_of(f, "statusKey");
				match f.get("statusText").and_then(Value::as_str) {
					Some(text) if !text.is_empty() => {
						self.statuses.insert(key, text.to_owned());
					},
					_ => {
						self.statuses.remove(&key);
					},
				}
				self.gen_chrome += 1;
			},
			"open_url" => {
				if let Some(url) = f
					.get("launchUrl")
					.or_else(|| f.get("url"))
					.and_then(Value::as_str)
				{
					crate::util::open_external(url);
					self.toast(format!("Opened {url} in the system browser"), ToastLevel::Info);
				}
			},
			_ => {},
		}
	}

	// ── user actions ──

	/// Composer submit. `!cmd` runs a shell command; otherwise a prompt whose
	/// streaming behaviour follows the send mode, or a steer when Esc armed
	/// one.
	pub fn submit(&mut self, text: &str) {
		self.submit_as(text, None);
	}

	/// Submit with an explicit send mode (`Ctrl+Q` follow-up), else the
	/// composer's.
	pub fn submit_as(&mut self, text: &str, forced: Option<SendMode>) {
		let text = text.trim_end();
		let attached = !self.attachments.is_empty();
		if (text.trim().is_empty() && !attached) || self.exited.is_some() {
			return;
		}
		if !text.trim().is_empty() {
			self.remember(text);
		}
		if !attached && let Some(command) = text.strip_prefix('!') {
			let command = command.trim_start_matches('!').trim();
			if !command.is_empty() {
				self.request(json!({"type": "bash", "command": command}), Pending::Other("bash"));
				self.queue_sync();
			}
			return;
		}
		let busy = self.busy();
		let mode = if let Some(mode) = forced {
			mode
		} else if busy && self.steer_armed {
			SendMode::Steer
		} else {
			self.mode
		};
		if self.steer_armed {
			self.steer_armed = false;
			self.gen_chrome += 1;
		}
		let (message, images) = crate::attach::prompt_payload(text, &self.attachments);
		let mut command = if busy && mode == SendMode::Interrupt {
			json!({"type": "abort_and_prompt", "message": message})
		} else if busy {
			let behavior = if mode == SendMode::FollowUp {
				"followUp"
			} else {
				"steer"
			};
			json!({"type": "prompt", "message": message, "streamingBehavior": behavior})
		} else {
			json!({"type": "prompt", "message": message})
		};
		if let Some(images) = images {
			command["images"] = images;
		}
		if attached {
			self.attachments.clear();
			self.gen_attach += 1;
		}
		self.request(command, Pending::Prompt);
	}

	/// Drop one attachment from the draft.
	pub fn remove_attachment(&mut self, index: usize) {
		if index < self.attachments.len() {
			self.attachments.remove(index);
			self.gen_attach += 1;
		}
	}

	/// Stop the turn and take queued steers/follow-ups back into the composer
	/// (the TUI's Esc), so nothing stale runs after the abort.
	pub fn abort(&mut self) {
		self.request(json!({"type": "abort_and_restore_queue"}), Pending::AbortRestore);
	}

	/// Withdraw one queued message (`queue`: `steering` or `followUp`); with
	/// `restore`, its text goes back into the composer.
	pub fn remove_queued(&mut self, text: &str, queue: &str, restore: bool) {
		self.request(
			json!({"type": "remove_queued_message", "message": text, "queue": queue}),
			Pending::RemoveQueued { text: text.to_owned(), restore },
		);
	}

	/// Withdraw every removable queued message.
	pub fn clear_queue(&mut self) {
		let steer: Vec<String> = self
			.queue_steer
			.iter()
			.skip(self.live_steered)
			.cloned()
			.collect();
		let follow = self.queue_follow.clone();
		for text in steer {
			self.remove_queued(&text, "steering", false);
		}
		for text in follow {
			self.remove_queued(&text, "followUp", false);
		}
	}

	fn restore_to_composer(&mut self, text: &str) {
		match &mut self.compose_append {
			Some(pending) => {
				pending.push_str("\n\n");
				pending.push_str(text);
			},
			None => self.compose_append = Some(text.to_owned()),
		}
	}

	pub fn set_mode(&mut self, mode: SendMode) {
		self.mode = mode;
		self.steer_armed = false;
		self.gen_chrome += 1;
	}

	/// Esc while the agent works: arm (or disarm) a steer for the typed message.
	pub fn toggle_steer(&mut self) -> bool {
		if !self.busy() {
			return false;
		}
		self.steer_armed = !self.steer_armed;
		self.gen_chrome += 1;
		true
	}

	/// Answer the front dialog. `answer` holds the response fields (`value`,
	/// `confirmed`, `cancelled`, `answers`).
	pub fn answer_dialog(&mut self, id: &str, answer: Value) {
		if id.starts_with("local:") {
			self
				.dialogs
				.retain(|d| d.get("id").and_then(Value::as_str) != Some(id));
			self.gen_dialog += 1;
			let value = answer
				.get("value")
				.and_then(Value::as_str)
				.map(str::to_owned);
			if let Some(agent) = id.strip_prefix("local:steer:") {
				if let Some(message) = value.filter(|v| !v.trim().is_empty()) {
					self.steer_subagent(agent, &message);
				}
				return;
			}
			match (id, value) {
				("local:model", Some(choice)) => {
					if let Some((provider, model)) = choice.split_once('/') {
						self.command(
							json!({"type": "set_model", "provider": provider, "modelId": model, "temporary": true}),
							"Model",
						);
					}
				},
				("local:login", Some(choice)) => {
					if let Some(provider) = self.local_values.get(&choice).cloned() {
						self.notice(
							format!(
								"Signing in to {choice}: finish in the browser window that opens. If it \
								 cannot reach this machine, paste the final redirect URL or code when \
								 asked."
							),
							ToastLevel::Info,
						);
						self.request(
							json!({"type": "login", "providerId": provider}),
							Pending::Login(choice),
						);
					}
				},
				("local:logout-provider", Some(choice)) => {
					if let Some(provider) = self.local_values.get(&choice).cloned() {
						self.request(
							json!({"type": "get_logout_accounts", "providerId": provider}),
							Pending::LogoutAccounts(provider),
						);
					}
				},
				("local:logout", Some(choice)) => {
					if let Some((provider, credential)) = self
						.local_values
						.get(&choice)
						.and_then(|v| v.split_once(' '))
					{
						let credential: i64 = credential.parse().unwrap_or(-1);
						let provider = provider.to_owned();
						self.request(
							json!({"type": "logout", "providerId": provider, "credentialId": credential}),
							Pending::Logout(provider),
						);
					}
				},
				("local:history", Some(choice)) => {
					let full = self
						.history_full
						.iter()
						.find(|h| {
							h.lines()
								.next()
								.unwrap_or_default()
								.chars()
								.take(160)
								.collect::<String>()
								== choice
						})
						.cloned();
					self.compose = Some(full.unwrap_or(choice));
				},
				_ => {},
			}
			return;
		}
		let mut frame = json!({"type": "extension_ui_response", "id": id});
		if let (Value::Object(frame), Value::Object(answer)) = (&mut frame, answer) {
			frame.extend(answer);
		}
		self.agent.send(frame);
		self
			.dialogs
			.retain(|d| d.get("id").and_then(Value::as_str) != Some(id));
		self.gen_dialog += 1;
	}

	/// Send a command whose result shows up in `get_state`.
	pub fn command(&mut self, command: Value, what: &'static str) {
		self.request(command, Pending::Refresh(what));
	}

	/// A short toast from a UI action.
	pub fn flash(&mut self, text: impl Into<String>, level: ToastLevel) {
		self.toast(text, level);
	}

	/// `Alt+M` / `Alt+P`: list models, then pick one in a local dialog.
	/// Alt+S / `/swarm`: open the swarm panel.
	pub fn open_swarm(&mut self) {
		self.swarm.open = true;
		self.swarm.generation += 1;
		self.request(json!({"type": "get_swarm_models"}), Pending::SwarmModels);
	}

	/// Close the panel; a run of this host is cancelled with it (as in the TUI).
	pub fn close_swarm(&mut self) {
		if self.swarm.running && self.swarm.source == "client" {
			self.request(json!({"type": "swarm_abort"}), Pending::Other("swarm_abort"));
		}
		self.swarm.open = false;
		self.swarm.generation += 1;
	}

	pub fn swarm_toggle(&mut self, selector: &str) {
		if let Some(i) = self.swarm.selected.iter().position(|s| s == selector) {
			self.swarm.selected.remove(i);
		} else {
			self.swarm.selected.push(selector.to_owned());
		}
		self.swarm.generation += 1;
	}

	pub fn swarm_run(&mut self, prompt: &str) {
		if prompt.trim().is_empty() {
			self.flash("Type a prompt for the swarm", ToastLevel::Warn);
			return;
		}
		if self.swarm.selected.is_empty() {
			self.flash("Pick at least one model", ToastLevel::Warn);
			return;
		}
		self.swarm.prompt = prompt.to_owned();
		let selectors = self.swarm.selected.clone();
		self.request(
			json!({"type": "swarm_run", "prompt": prompt, "selectors": selectors}),
			Pending::Other("swarm_run"),
		);
	}

	pub fn swarm_abort(&mut self) {
		self.request(json!({"type": "swarm_abort"}), Pending::Other("swarm_abort"));
	}

	/// Clear the finished run and go back to the checklist.
	pub fn swarm_reset(&mut self) {
		if !self.swarm.running {
			self.swarm.order.clear();
			self.swarm.answers.clear();
			self.swarm.generation += 1;
		}
	}

	fn on_swarm_event(&mut self, f: &Value) {
		let source = f
			.get("source")
			.and_then(Value::as_str)
			.unwrap_or("client")
			.to_owned();
		let Some(event) = f.get("event") else { return };
		let selector = event
			.get("selector")
			.and_then(Value::as_str)
			.unwrap_or_default()
			.to_owned();
		match event
			.get("kind")
			.and_then(Value::as_str)
			.unwrap_or_default()
		{
			"start" => {
				let swarm = &mut self.swarm;
				swarm.source = source;
				swarm.prompt = event
					.get("prompt")
					.and_then(Value::as_str)
					.unwrap_or_default()
					.to_owned();
				swarm.order = event
					.get("selectors")
					.and_then(Value::as_array)
					.into_iter()
					.flatten()
					.filter_map(Value::as_str)
					.map(str::to_owned)
					.collect();
				swarm.answers = swarm
					.order
					.iter()
					.map(|s| (s.clone(), SwarmAnswer { status: "streaming".into(), ..default_answer() }))
					.collect();
				swarm.running = true;
				swarm.generation += 1;
			},
			"delta" => {
				if let Some(answer) = self.swarm.answers.get_mut(&selector) {
					answer.text.push_str(
						event
							.get("delta")
							.and_then(Value::as_str)
							.unwrap_or_default(),
					);
					self.swarm.gen_text += 1;
				}
			},
			"answer" => {
				let answer = self.swarm.answers.entry(selector.clone()).or_default();
				if !self.swarm.order.contains(&selector) {
					self.swarm.order.push(selector);
				}
				answer.status = event
					.get("status")
					.and_then(Value::as_str)
					.unwrap_or("done")
					.to_owned();
				if let Some(text) = event
					.get("text")
					.and_then(Value::as_str)
					.filter(|t| !t.is_empty())
				{
					answer.text = text.to_owned();
				}
				answer.error = event
					.get("error")
					.and_then(Value::as_str)
					.map(str::to_owned);
				self.swarm.generation += 1;
			},
			"finish" => {
				self.swarm.running = false;
				for answer in self
					.swarm
					.answers
					.values_mut()
					.filter(|a| a.status == "streaming")
				{
					answer.status = "aborted".into();
				}
				self.swarm.generation += 1;
			},
			_ => {},
		}
	}

	/// Re-read the subagent registry (one request in flight at a time).
	pub fn refresh_subagents(&mut self) {
		if self.subagents_inflight {
			self.subagents_dirty = true;
			return;
		}
		self.subagents_inflight = true;
		self.request(json!({"type": "get_subagents"}), Pending::Subagents);
	}

	/// Handle a frame as if the harness sent it (UI test scripts).
	pub fn inject_frame(&mut self, frame: &Value) {
		self.on_frame(frame);
	}

	/// Replace the subagent snapshots (UI test scripts).
	pub fn inject_subagents(&mut self, list: Vec<Value>) {
		self.subagents = list;
		self.subagents_pinned = true;
		self.gen_hub += 1;
		self.gen_chrome += 1;
	}

	/// Alt+A / `/agents`: open the agent hub.
	pub fn open_hub(&mut self) {
		self.hub = Some(None);
		self.gen_hub += 1;
		self.refresh_subagents();
	}

	pub fn close_hub(&mut self) {
		self.hub = None;
		self.hub_messages.clear();
		self.gen_hub += 1;
	}

	/// Show one subagent's transcript in the hub (`None` back to the list).
	pub fn hub_show(&mut self, id: Option<String>) {
		self.hub = Some(id.clone());
		self.hub_messages.clear();
		self.hub_next_byte = 0;
		self.gen_hub += 1;
		if let Some(id) = id {
			self.read_subagent(&id);
		}
	}

	fn read_subagent(&mut self, id: &str) {
		let from = self.hub_next_byte;
		self.request(
			json!({"type": "get_subagent_messages", "subagentId": id, "fromByte": from}),
			Pending::SubagentMessages(id.to_owned()),
		);
	}

	pub fn cancel_subagent(&mut self, id: &str) {
		self.request(
			json!({"type": "cancel_subagent", "subagentId": id}),
			Pending::Other("cancel_subagent"),
		);
	}

	pub fn steer_subagent(&mut self, id: &str, message: &str) {
		self.request(
			json!({"type": "steer_subagent", "subagentId": id, "message": message}),
			Pending::Other("steer_subagent"),
		);
	}

	/// `/usage`: provider limits and session totals, as a sheet.
	pub fn show_usage(&mut self) {
		self.request(json!({"type": "get_usage_report"}), Pending::Usage);
	}

	/// `/login`: choose a provider to sign in to (Claude Pro/Max first).
	pub fn pick_login(&mut self) {
		self.request(json!({"type": "get_login_providers"}), Pending::Providers { logout: false });
	}

	/// `/logout`: choose a signed-in provider, then the account to remove.
	pub fn pick_logout(&mut self) {
		self.request(json!({"type": "get_login_providers"}), Pending::Providers { logout: true });
	}

	fn open_local_select(&mut self, id: &str, title: &str, rows: Vec<(String, String, String)>) {
		self.local_values = rows
			.iter()
			.map(|(label, value, _)| (label.clone(), value.clone()))
			.collect();
		let options: Vec<&str> = rows.iter().map(|(label, ..)| label.as_str()).collect();
		let details: Vec<Value> = rows
			.iter()
			.map(|(_, _, detail)| json!({"description": detail}))
			.collect();
		self
			.dialogs
			.retain(|d| d.get("id").and_then(Value::as_str) != Some(id));
		self.dialogs.push_front(json!({"id": id, "method": "select", "title": title, "options": options, "optionDetails": details}));
		self.gen_dialog += 1;
	}

	fn open_providers(&mut self, data: &Value, logout: bool) {
		let mut providers: Vec<&Value> = data
			.get("providers")
			.and_then(Value::as_array)
			.into_iter()
			.flatten()
			.filter(|p| p.get("available").and_then(Value::as_bool) != Some(false))
			.filter(|p| !logout || p.get("authenticated").and_then(Value::as_bool) == Some(true))
			.collect();
		// Claude subscriptions first, then signed-in providers, then by name.
		let key = |p: &Value| {
			let id = p.get("id").and_then(Value::as_str).unwrap_or_default();
			let signed = p.get("authenticated").and_then(Value::as_bool) == Some(true);
			(
				id != "anthropic",
				!signed,
				p.get("name")
					.and_then(Value::as_str)
					.unwrap_or(id)
					.to_lowercase(),
			)
		};
		providers.sort_by_key(|p| key(p));
		if providers.is_empty() {
			self.toast(
				if logout {
					"Not signed in to any provider"
				} else {
					"No sign-in providers"
				},
				ToastLevel::Warn,
			);
			return;
		}
		let rows = providers
			.iter()
			.map(|p| {
				let id = p
					.get("id")
					.and_then(Value::as_str)
					.unwrap_or_default()
					.to_owned();
				let name = p
					.get("name")
					.and_then(Value::as_str)
					.unwrap_or(&id)
					.to_owned();
				let detail = if p.get("authenticated").and_then(Value::as_bool) == Some(true) {
					"signed in"
				} else {
					""
				};
				(name, id, detail.to_owned())
			})
			.collect();
		if logout {
			self.open_local_select("local:logout-provider", "Sign out of", rows);
		} else {
			self.open_local_select("local:login", "Sign in", rows);
		}
	}

	fn open_accounts(&mut self, provider: &str, data: &Value) {
		let rows: Vec<(String, String, String)> = data
			.get("accounts")
			.and_then(Value::as_array)
			.into_iter()
			.flatten()
			.filter_map(|a| {
				let credential = a.get("credentialId").and_then(Value::as_i64)?;
				let label = a.get("label").and_then(Value::as_str).unwrap_or(provider);
				let detail = a.get("detail").and_then(Value::as_str).unwrap_or_default();
				let active = if a.get("active").and_then(Value::as_bool) == Some(true) {
					" · in use"
				} else {
					""
				};
				Some((
					format!("{label} #{credential}"),
					format!("{provider} {credential}"),
					format!("{detail}{active}"),
				))
			})
			.collect();
		if rows.is_empty() {
			self.toast(format!("No stored accounts for {provider}"), ToastLevel::Warn);
			return;
		}
		self.open_local_select("local:logout", "Remove account", rows);
	}

	/// Ask the harness for the chart under a table (see `figures`).
	pub fn chart_table(&mut self, key: u64, header: &[String], rows: &[Vec<String>]) {
		self.request(
			json!({"type": "chart_table", "header": header, "rows": rows}),
			Pending::Chart(key),
		);
	}

	/// `/resume`: list saved sessions (this project's, or `all`).
	pub fn pick_resume(&mut self, all: bool) {
		let scope = if all { "all" } else { "project" };
		self.request(json!({"type": "list_sessions", "scope": scope}), Pending::Sessions { all });
	}

	/// Close the resume picker; `choice` (a session file) switches to it.
	pub fn close_resume(&mut self, choice: Option<&str>) {
		let current = self.resume.take().and_then(|r| r.current);
		self.gen_dialog += 1;
		let Some(path) = choice else { return };
		if current.as_deref() == Some(path) {
			return;
		}
		if self.busy() {
			self.flash("Stop the agent before resuming another session", ToastLevel::Warn);
			return;
		}
		self.request(json!({"type": "switch_session", "sessionPath": path}), Pending::Resume);
	}

	/// Inject a `/resume` list (UI test scripts).
	pub fn inject_resume(&mut self, data: &Value, all: bool) {
		self.resume = Some(ResumeList {
			sessions: data
				.get("sessions")
				.and_then(Value::as_array)
				.cloned()
				.unwrap_or_default(),
			current: data
				.get("current")
				.and_then(Value::as_str)
				.map(str::to_owned),
			all,
		});
		self.gen_dialog += 1;
	}

	pub fn pick_model(&mut self) {
		self.request(json!({"type": "get_available_models"}), Pending::Models);
	}

	fn open_model_picker(&mut self, data: &Value) {
		let models: Vec<Value> = data
			.get("models")
			.and_then(Value::as_array)
			.cloned()
			.unwrap_or_default()
			.into_iter()
			.filter(|m| {
				m.get("provider").and_then(Value::as_str).is_some()
					&& m.get("id").and_then(Value::as_str).is_some()
			})
			.collect();
		if models.is_empty() {
			self.toast("No models available", ToastLevel::Warn);
			return;
		}
		let current = self.state.get("model").map(|m| {
			format!(
				"{}/{}",
				m.get("provider")
					.and_then(Value::as_str)
					.unwrap_or_default(),
				m.get("id").and_then(Value::as_str).unwrap_or_default()
			)
		});
		self.model_picker = Some(ModelPicker { models, current });
		self.gen_dialog += 1;
	}

	/// Close the model picker; `choice` (`provider/id`) switches the session
	/// model.
	pub fn close_model_picker(&mut self, choice: Option<&str>) {
		self.model_picker = None;
		self.gen_dialog += 1;
		if let Some((provider, model)) = choice.and_then(|c| c.split_once('/')) {
			self.command(
				json!({"type": "set_model", "provider": provider, "modelId": model, "temporary": true}),
				"Model",
			);
		}
	}

	/// Prompt history, oldest first: user messages on the path, then what was
	/// sent or cleared here and is not in the transcript yet.
	pub fn history(&self) -> Vec<String> {
		let mut out: Vec<String> = Vec::new();
		for entry in self.path() {
			let Some(message) = entry.get("message") else {
				continue;
			};
			if role(message) != Some("user") {
				continue;
			}
			let text = match message.get("content") {
				Some(Value::String(s)) => s.clone(),
				Some(Value::Array(blocks)) => blocks
					.iter()
					.filter_map(|b| b.get("text").and_then(Value::as_str))
					.collect::<Vec<_>>()
					.join("\n"),
				_ => continue,
			};
			if !text.trim().is_empty() {
				out.push(text);
			}
		}
		for text in &self.sent {
			if !out.contains(text) {
				out.push(text.clone());
			}
		}
		out.dedup();
		out
	}

	/// Keep a sent prompt or cleared draft for history; ends a history walk.
	pub fn remember(&mut self, text: &str) {
		let text = text.trim_end().to_owned();
		if !text.trim().is_empty() && self.sent.last() != Some(&text) {
			self.sent.push(text);
			if self.sent.len() > 100 {
				self.sent.remove(0);
			}
		}
		self.history_at = None;
	}

	/// `Up` / `Down` in the composer: the older or newer prompt, or `None` to
	/// leave the key to the editor. Only an empty draft or an unchanged
	/// recalled one walks history.
	pub fn history_step(&mut self, older: bool, draft: &str) -> Option<String> {
		let history = self.history();
		let walking = self
			.history_at
			.is_some_and(|i| history.get(i).is_some_and(|h| h == draft));
		if !walking {
			self.history_at = None;
			if !draft.is_empty() || !older {
				return None;
			}
			self.history_draft = draft.to_owned();
		}
		let next = match (self.history_at, older) {
			(None, true) => history.len().checked_sub(1)?,
			(Some(i), true) => i.checked_sub(1)?,
			(Some(i), false) if i + 1 < history.len() => i + 1,
			(Some(_), false) => {
				self.history_at = None;
				return Some(std::mem::take(&mut self.history_draft));
			},
			(None, false) => return None,
		};
		self.history_at = Some(next);
		history.get(next).cloned()
	}

	/// `Ctrl+R`: history (newest first, filtered by the draft) in a local
	/// dialog.
	pub fn pick_history(&mut self, filter: &str) {
		let needle = filter.trim().to_lowercase();
		let mut items: Vec<String> = self
			.history()
			.into_iter()
			.rev()
			.filter(|h| needle.is_empty() || h.to_lowercase().contains(&needle))
			.collect();
		items.dedup();
		items.truncate(200);
		if items.is_empty() {
			self.toast(
				if needle.is_empty() {
					"No prompt history yet".to_owned()
				} else {
					format!("No prompt matches \"{filter}\"")
				},
				ToastLevel::Info,
			);
			return;
		}
		let details: Vec<Value> = items.iter().map(|_| json!({})).collect();
		let options: Vec<Value> = items
			.iter()
			.map(|h| {
				json!(
					h.lines()
						.next()
						.unwrap_or_default()
						.chars()
						.take(160)
						.collect::<String>()
				)
			})
			.collect();
		// Options show the first line; keep the full texts to answer with.
		self.history_full = items;
		self
			.dialogs
			.retain(|d| d.get("id").and_then(Value::as_str) != Some("local:history"));
		self.dialogs.push_front(json!({"id": "local:history", "method": "select", "title": "Prompt history", "options": options, "optionDetails": details}));
		self.gen_dialog += 1;
	}

	/// `Alt+Up`: take the newest removable queued message back into the
	/// composer (after the harness confirms). False when nothing can be.
	pub fn dequeue(&mut self) -> bool {
		if let Some(message) = self.queue_follow.last().cloned() {
			self.remove_queued(&message, "followUp", true);
		} else if self.queue_steer.len() > self.live_steered {
			let message = self.queue_steer.last().cloned().unwrap_or_default();
			self.remove_queued(&message, "steering", true);
		} else {
			return false;
		}
		true
	}

	pub fn take_toasts(&mut self) -> Vec<(String, ToastLevel)> {
		std::mem::take(&mut self.toasts)
	}

	/// Entries on the active branch, root first (`recomputePath`).
	pub fn path(&self) -> Vec<&Value> {
		let mut path = Vec::new();
		let mut current = match &self.leaf_id {
			Some(leaf) => self.index.get(leaf).map(|&i| &self.entries[i]),
			None => self.entries.last(),
		};
		let mut guard = 0;
		while let Some(entry) = current {
			path.push(entry);
			guard += 1;
			if guard > self.entries.len() {
				break;
			}
			current = entry
				.get("parentId")
				.and_then(Value::as_str)
				.and_then(|p| self.index.get(p))
				.map(|&i| &self.entries[i]);
		}
		path.reverse();
		path
	}

	pub fn shutdown(&mut self) {
		self.agent.shutdown();
	}
}

impl Drop for Session {
	fn drop(&mut self) {
		self.agent.shutdown();
	}
}

pub fn role(message: &Value) -> Option<&str> {
	message.get("role").and_then(Value::as_str)
}

fn str_of(v: &Value, key: &str) -> String {
	v.get(key)
		.and_then(Value::as_str)
		.unwrap_or_default()
		.to_owned()
}

fn strings(v: Option<&Value>) -> Vec<String> {
	v.and_then(Value::as_array)
		.map(|a| {
			a.iter()
				.map(|x| {
					x.as_str()
						.map(str::to_owned)
						.unwrap_or_else(|| crate::util::text_of(x))
				})
				.collect()
		})
		.unwrap_or_default()
}

/// All sessions, keyed by id.
#[derive(Resource, Default)]
pub struct Sessions {
	pub map: HashMap<SessionId, Session>,
	next:    SessionId,
}

impl Sessions {
	pub fn spawn(&mut self, options: &SpawnOptions) -> Result<SessionId, String> {
		self.next += 1;
		let id = self.next;
		let session = Session::spawn(id, options)
			.map_err(|e| format!("could not start `{}`: {e}", options.program))?;
		self.map.insert(id, session);
		Ok(id)
	}

	pub fn get(&self, id: SessionId) -> Option<&Session> {
		self.map.get(&id)
	}

	pub fn get_mut(&mut self, id: SessionId) -> Option<&mut Session> {
		self.map.get_mut(&id)
	}
}

/// Pump every session's events each frame.
pub fn pump_sessions(mut sessions: ResMut<Sessions>, mut toasts: ResMut<crate::toast::Toasts>) {
	for session in sessions.map.values_mut() {
		session.pump();
		for (text, level) in session.take_toasts() {
			toasts.push(text, level);
		}
	}
}

fn default_answer() -> SwarmAnswer {
	SwarmAnswer::default()
}
