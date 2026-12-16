//! The agent as seen by a UI: a stream of wire events in, commands out.
//!
//! [`AgentHandle`] is the seam between the Bevy UI and whatever runs the agent.
//! Today the only implementation is [`RpcAgent`], which spawns a harness
//! (`rabid --mode rpc-ui`, the TypeScript harness, or later `rabid-rs --mode
//! rpc-ui`) and speaks the RPC protocol (`docs/rpc.md`) over its stdio. The
//! in-process Rust core will implement the same trait, so the UI never changes.
//!
//! Frames are kept as [`serde_json::Value`]: the UI reducers read the fields
//! they render, and an unknown or newer frame never fails to decode.

mod chunk;
mod rpc;

pub use rpc::{RpcAgent, SpawnOptions};
use serde_json::Value;

/// Something the agent said.
#[derive(Debug, Clone)]
pub enum AgentEvent {
	/// The `ready` frame; commands sent before it are queued by the transport.
	Ready(Value),
	/// A response to a command sent with [`AgentHandle::request`]; `id` is the
	/// one it returned.
	Response { id: String, success: bool, data: Value, error: Option<String> },
	/// Any other frame: session events, `extension_ui_request`, `prompt_result`,
	/// …
	Frame(Value),
	/// A line on stderr (the harness logs there).
	Stderr(String),
	/// The agent is gone; no further events follow.
	Exited { code: Option<i32>, reason: String },
}

/// The UI's view of a running agent.
pub trait AgentHandle: Send + Sync {
	/// Send a command and return the id its [`AgentEvent::Response`] will carry.
	fn request(&mut self, command: Value) -> String;
	/// Send a frame that has no response (e.g. `extension_ui_response`).
	fn send(&mut self, frame: Value);
	/// Next pending event, without blocking.
	fn try_event(&mut self) -> Option<AgentEvent>;
	/// Stop the agent and everything it started.
	fn shutdown(&mut self);
}
