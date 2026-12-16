//! [`RpcAgent`]: a harness child process speaking the RPC protocol over stdio.

use std::{
	collections::VecDeque,
	io::{BufRead, BufReader, Write},
	path::PathBuf,
	process::{Child, Command, Stdio},
	sync::{
		Arc,
		atomic::{AtomicU64, Ordering},
	},
	thread,
	time::Duration,
};

use crossbeam_channel::{Receiver, Sender, unbounded};
use serde_json::{Value, json};

use crate::{AgentEvent, AgentHandle, chunk::Reassembler};

/// How to start the harness.
#[derive(Debug, Clone)]
pub struct SpawnOptions {
	/// Executable; defaults to `$RABID_BIN` or `rabid`.
	pub program:    String,
	/// Arguments; defaults to `["--mode", "rpc-ui"]`.
	pub args:       Vec<String>,
	/// Working directory of the session.
	pub cwd:        PathBuf,
	/// Extra arguments appended after `args` (`--resume <path>`, `--continue`,
	/// `--model …`).
	pub extra_args: Vec<String>,
}

impl SpawnOptions {
	pub fn new(cwd: impl Into<PathBuf>) -> Self {
		Self {
			program:    std::env::var("RABID_BIN").unwrap_or_else(|_| "rabid".to_owned()),
			args:       vec!["--mode".into(), "rpc-ui".into(), "--rpc-figures".into()],
			cwd:        cwd.into(),
			extra_args: Vec::new(),
		}
	}
}

/// Inbound frames reassembled after protocol v2 is negotiated may reach this
/// size.
const MAX_REASSEMBLED: usize = 64 << 20;

/// A running harness process.
pub struct RpcAgent {
	writer:  Sender<Option<Value>>,
	events:  Receiver<AgentEvent>,
	/// Events read ahead while waiting for something else; drained first.
	backlog: VecDeque<AgentEvent>,
	next_id: Arc<AtomicU64>,
	child:   Option<Child>,
}

impl RpcAgent {
	/// Start the process. Commands may be sent at once; the server reads stdin
	/// after `ready`.
	pub fn spawn(options: &SpawnOptions) -> std::io::Result<Self> {
		let mut command = Command::new(&options.program);
		command
			.args(&options.args)
			.args(&options.extra_args)
			.current_dir(&options.cwd)
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::piped());
		#[cfg(unix)]
		{
			use std::os::unix::process::CommandExt as _;
			// Own process group, so shutdown can take down everything the agent
			// started.
			command.process_group(0);
		}
		let mut child = command.spawn()?;
		let stdin = child.stdin.take().expect("stdin piped");
		let stdout = child.stdout.take().expect("stdout piped");
		let stderr = child.stderr.take().expect("stderr piped");

		let (event_tx, events) = unbounded();
		let (writer, write_rx) = unbounded::<Option<Value>>();
		let next_id = Arc::new(AtomicU64::new(1));

		// Writer: one thread owns stdin. `None` closes it.
		thread::Builder::new()
			.name("rabid-rpc-writer".into())
			.spawn(move || {
				let mut stdin = stdin;
				while let Ok(Some(frame)) = write_rx.recv() {
					let mut line = frame.to_string();
					line.push('\n');
					if stdin
						.write_all(line.as_bytes())
						.and_then(|()| stdin.flush())
						.is_err()
					{
						break;
					}
				}
			})?;

		// Reader: stdout frames -> events, with v2 negotiation and chunk
		// reassembly.
		{
			let event_tx = event_tx.clone();
			let writer = writer.clone();
			thread::Builder::new()
				.name("rabid-rpc-reader".into())
				.spawn(move || {
					read_frames(BufReader::new(stdout), &event_tx, &writer);
				})?;
		}
		{
			let event_tx = event_tx.clone();
			thread::Builder::new()
				.name("rabid-rpc-stderr".into())
				.spawn(move || {
					for line in BufReader::new(stderr).lines().map_while(Result::ok) {
						if event_tx.send(AgentEvent::Stderr(line)).is_err() {
							break;
						}
					}
				})?;
		}

		Ok(Self { writer, events, backlog: VecDeque::new(), next_id, child: Some(child) })
	}

	/// Process id (also the process group id on Unix).
	pub fn pid(&self) -> Option<u32> {
		self.child.as_ref().map(Child::id)
	}

	fn poll_exit(&mut self) -> Option<AgentEvent> {
		let child = self.child.as_mut()?;
		match child.try_wait() {
			Ok(Some(status)) => {
				self.child = None;
				Some(AgentEvent::Exited {
					code:   status.code(),
					reason: format!("agent exited ({status})"),
				})
			},
			Ok(None) => None,
			Err(error) => {
				self.child = None;
				Some(AgentEvent::Exited { code: None, reason: format!("agent wait failed: {error}") })
			},
		}
	}
}

fn read_frames(stdout: impl BufRead, events: &Sender<AgentEvent>, writer: &Sender<Option<Value>>) {
	let mut chunks: Option<Reassembler> = None;
	for line in stdout.lines() {
		let Ok(line) = line else { break };
		if line.trim().is_empty() {
			continue;
		}
		let frame: Value = match serde_json::from_str(&line) {
			Ok(frame) => frame,
			Err(error) => {
				let _ = events.send(AgentEvent::Stderr(format!("undecodable frame: {error}")));
				continue;
			},
		};
		let frame = if frame.get("type").and_then(Value::as_str) == Some("rpc_chunk") {
			let Some(reassembler) = chunks.as_mut() else {
				let _ = events.send(AgentEvent::Exited {
					code:   None,
					reason: "rpc_chunk before protocol v2".into(),
				});
				return;
			};
			match reassembler.push(&frame) {
				Ok(Some(frame)) => frame,
				Ok(None) => continue,
				Err(error) => {
					let _ = events.send(AgentEvent::Exited {
						code:   None,
						reason: format!("protocol error: {error}"),
					});
					return;
				},
			}
		} else {
			frame
		};
		let event = match frame.get("type").and_then(Value::as_str) {
			Some("ready") => {
				let v2 = frame
					.get("supportedProtocolVersions")
					.and_then(Value::as_array)
					.is_some_and(|versions| versions.iter().any(|v| v.as_u64() == Some(2)));
				if v2 {
					let max = frame
						.get("maxReassembledFrameBytes")
						.and_then(Value::as_u64)
						.map_or(MAX_REASSEMBLED, |n| (n as usize).min(MAX_REASSEMBLED));
					chunks = Some(Reassembler::new(max));
					let _ = writer.send(Some(
						json!({"id": "protocol-1", "type": "negotiate_protocol", "protocolVersion": 2}),
					));
				}
				AgentEvent::Ready(frame)
			},
			Some("response") if frame.get("id").and_then(Value::as_str) == Some("protocol-1") => {
				continue;
			},
			Some("response") => AgentEvent::Response {
				id:      frame
					.get("id")
					.and_then(Value::as_str)
					.unwrap_or_default()
					.to_owned(),
				success: frame
					.get("success")
					.and_then(Value::as_bool)
					.unwrap_or(false),
				error:   frame
					.get("error")
					.and_then(Value::as_str)
					.map(str::to_owned),
				data:    frame.get("data").cloned().unwrap_or(Value::Null),
			},
			_ => AgentEvent::Frame(frame),
		};
		if events.send(event).is_err() {
			return;
		}
	}
	let _ =
		events.send(AgentEvent::Exited { code: None, reason: "agent closed its output".into() });
}

impl AgentHandle for RpcAgent {
	fn request(&mut self, mut command: Value) -> String {
		let id = format!("ui-{}", self.next_id.fetch_add(1, Ordering::Relaxed));
		if let Value::Object(map) = &mut command {
			map.insert("id".into(), Value::String(id.clone()));
		}
		let _ = self.writer.send(Some(command));
		id
	}

	fn send(&mut self, frame: Value) {
		let _ = self.writer.send(Some(frame));
	}

	fn try_event(&mut self) -> Option<AgentEvent> {
		if let Some(event) = self.backlog.pop_front() {
			return Some(event);
		}
		match self.events.try_recv() {
			Ok(event) => Some(event),
			Err(_) => self.poll_exit(),
		}
	}

	fn shutdown(&mut self) {
		// Closing stdin asks for a clean exit; the process group is killed if it
		// lingers.
		let _ = self.writer.send(None);
		let Some(mut child) = self.child.take() else {
			return;
		};
		thread::spawn(move || {
			for _ in 0..20 {
				if matches!(child.try_wait(), Ok(Some(_))) {
					return;
				}
				thread::sleep(Duration::from_millis(50));
			}
			#[cfg(unix)]
			// SAFETY: plain syscall; a negative pid addresses the child's own process group.
			unsafe {
				libc::kill(-(child.id() as i32), libc::SIGTERM);
			}
			thread::sleep(Duration::from_secs(1));
			if !matches!(child.try_wait(), Ok(Some(_))) {
				#[cfg(unix)]
				// SAFETY: as above.
				unsafe {
					libc::kill(-(child.id() as i32), libc::SIGKILL);
				}
				let _ = child.kill();
			}
			let _ = child.wait();
		});
	}
}

impl Drop for RpcAgent {
	fn drop(&mut self) {
		self.shutdown();
	}
}
