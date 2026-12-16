//! `cargo run -p rabid-agent-rpc --example probe -- [cwd]`: start a harness,
//! print `get_state`.
use std::time::{Duration, Instant};

use rabid_agent_rpc::{AgentEvent, AgentHandle, RpcAgent, SpawnOptions};
use serde_json::json;

fn main() {
	let cwd = std::env::args().nth(1).unwrap_or_else(|| ".".into());
	let mut agent = RpcAgent::spawn(&SpawnOptions::new(cwd)).expect("spawn rabid");
	let id = agent.request(json!({"type": "get_state"}));
	let deadline = Instant::now() + Duration::from_secs(60);
	while Instant::now() < deadline {
		match agent.try_event() {
			Some(AgentEvent::Ready(frame)) => println!("ready: {frame}"),
			Some(AgentEvent::Response { id: got, success, data, error }) if got == id => {
				println!("get_state success={success} error={error:?}");
				let keys: Vec<_> = data
					.as_object()
					.map(|m| m.keys().cloned().collect())
					.unwrap_or_default();
				println!("keys: {keys:?}");
				println!(
					"model: {}",
					data
						.get("model")
						.map(|m| m.to_string())
						.unwrap_or_default()
						.chars()
						.take(300)
						.collect::<String>()
				);
				return;
			},
			Some(AgentEvent::Exited { reason, .. }) => panic!("{reason}"),
			Some(AgentEvent::Frame(f)) => println!("frame: {}", f.get("type").unwrap_or(&json!(null))),
			Some(_) => {},
			None => std::thread::sleep(Duration::from_millis(20)),
		}
	}
	panic!("timeout");
}
