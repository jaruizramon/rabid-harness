//! Concurrency slots of the local model, from the llama manager
//! (`GET /api/state`, UI on :8090 or `$RABID_LLAMA_MANAGER`). Two local agents
//! on a one-slot server run one after the other; this shows how many slots the
//! engine really serves, how full each one is, and warns when more local panes
//! work than there are slots.
//!
//! A background thread polls the manager every [`EVERY`] and sends the parsed
//! state down a channel; [`poll_local_slots`] keeps the latest in
//! [`LocalSlotsFeed`]. It is `None` when the manager is unreachable, the URL is
//! not loopback, or the loaded model reports no slots (older manager, vLLM,
//! Strata): nothing extra is drawn then.
//!
//! The request is a plain HTTP/1.0 GET over `std::net::TcpStream`, loopback
//! only, with short timeouts and a size cap.

use std::{
	hash::{Hash, Hasher},
	io::{self, Read, Write},
	net::{SocketAddr, TcpStream, ToSocketAddrs},
	time::{Duration, Instant},
};

use bevy::prelude::*;
use crossbeam_channel::{Receiver, Sender};
use serde_json::Value;

use crate::{
	session::{Session, Sessions},
	theme::{self, Theme},
};

/// Poll interval.
const EVERY: Duration = Duration::from_secs(2);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(500);
const READ_TIMEOUT: Duration = Duration::from_secs(2);
/// Whole request, however slowly the server drips.
const DEADLINE: Duration = Duration::from_secs(5);
/// Response cap (the real body is ~11 KB).
const MAX_RESPONSE: usize = 4 << 20;
const DEFAULT_MANAGER: &str = "http://127.0.0.1:8090";

/// One slot of the engine.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SlotRow {
	pub id:     u64,
	pub busy:   bool,
	/// Tokens resident in the slot's context (an idle slot keeps its state).
	pub tokens: Option<u64>,
	/// The slot's capacity.
	pub n_ctx:  Option<u64>,
}

/// What the manager says about the loaded, active model.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalSlots {
	pub model:           String,
	/// Slots the engine really serves.
	pub slots:           u64,
	/// `--parallel` the process was launched with.
	pub slots_requested: Option<u64>,
	pub rows:            Vec<SlotRow>,
	/// Open requests no slot has taken yet (a slot still prefilling has taken
	/// its request).
	pub queued:          Option<u64>,
	/// Per-slot context.
	pub context:         Option<u64>,
}

/// Parse a `/api/state` body. `None` when no model is loaded and active or it
/// reports no slot count.
pub fn parse_state(body: &[u8]) -> Option<LocalSlots> {
	let state: Value = serde_json::from_slice(body).ok()?;
	let models = state.get("models")?.as_array()?;
	let active = state.get("active").and_then(Value::as_str);
	let loaded = |m: &&Value| m.get("status").and_then(Value::as_str) == Some("loaded");
	let model = models
		.iter()
		.filter(loaded)
		.find(|m| m.get("active").and_then(Value::as_bool) == Some(true))
		.or_else(|| {
			models
				.iter()
				.filter(loaded)
				.find(|m| active.is_some() && m.get("id").and_then(Value::as_str) == active)
		})?;
	let num = |v: &Value, k: &str| v.get(k).and_then(Value::as_u64);
	let slots = num(model, "slots")?;
	let rows = model
		.get("slot_state")
		.and_then(Value::as_array)
		.map(|rows| {
			rows
				.iter()
				.map(|r| SlotRow {
					id:     num(r, "id").unwrap_or_default(),
					busy:   r.get("busy").and_then(Value::as_bool).unwrap_or(false),
					tokens: num(r, "tokens"),
					n_ctx:  num(r, "n_ctx"),
				})
				.collect()
		})
		.unwrap_or_default();
	Some(LocalSlots {
		model: model.get("id").and_then(Value::as_str)?.to_owned(),
		slots,
		slots_requested: num(model, "slots_requested"),
		rows,
		queued: num(model, "queued"),
		context: num(model, "context"),
	})
}

/// Where the manager is, resolved to a loopback socket address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
	addr: SocketAddr,
	host: String,
	path: String,
}

/// `http://127.0.0.1:8090`, `http://localhost:8090/prefix`. Anything but plain
/// HTTP to the loopback interface is refused: the app must not send requests to
/// arbitrary hosts because of an environment variable.
pub fn parse_target(url: &str) -> Result<Target, String> {
	let rest = url
		.trim()
		.strip_prefix("http://")
		.ok_or_else(|| format!("{url:?} is not an http:// URL"))?;
	let (authority, base) = rest.split_once('/').map_or((rest, ""), |(a, b)| (a, b));
	let (host, port) = match authority.rsplit_once(':') {
		Some((h, p)) => (
			h,
			p.parse::<u16>()
				.map_err(|_| format!("bad port in {url:?}"))?,
		),
		None => (authority, 80),
	};
	let ip = match host {
		"127.0.0.1" | "localhost" => "127.0.0.1",
		_ => return Err(format!("{host:?} is not loopback (127.0.0.1 or localhost)")),
	};
	let addr = (ip, port)
		.to_socket_addrs()
		.map_err(|e| e.to_string())?
		.next()
		.ok_or("no address")?;
	let base = base.trim_matches('/');
	let path = if base.is_empty() {
		"/api/state".to_owned()
	} else {
		format!("/{base}/api/state")
	};
	Ok(Target { addr, host: authority.to_owned(), path })
}

/// `GET` the target and return the response body.
pub fn get_body(target: &Target) -> io::Result<Vec<u8>> {
	let mut stream = TcpStream::connect_timeout(&target.addr, CONNECT_TIMEOUT)?;
	stream.set_read_timeout(Some(READ_TIMEOUT))?;
	stream.set_write_timeout(Some(READ_TIMEOUT))?;
	let request = format!(
		"GET {} HTTP/1.0\r\nHost: {}\r\nAccept: application/json\r\nConnection: close\r\n\r\n",
		target.path, target.host
	);
	stream.write_all(request.as_bytes())?;
	read_response(&mut stream)
}

/// Read to EOF (bounded in size and time), check the status and strip the
/// headers, honouring `Content-Length` and chunked bodies.
fn read_response(stream: &mut impl Read) -> io::Result<Vec<u8>> {
	let invalid = |m: &str| io::Error::new(io::ErrorKind::InvalidData, m.to_owned());
	let started = Instant::now();
	let mut raw = Vec::new();
	let mut buf = [0u8; 8192];
	loop {
		let n = stream.read(&mut buf)?;
		if n == 0 {
			break;
		}
		raw.extend_from_slice(&buf[..n]);
		if raw.len() > MAX_RESPONSE {
			return Err(invalid("response too large"));
		}
		if started.elapsed() > DEADLINE {
			return Err(io::Error::new(io::ErrorKind::TimedOut, "response too slow"));
		}
	}
	let split = raw
		.windows(4)
		.position(|w| w == b"\r\n\r\n")
		.ok_or_else(|| invalid("no header terminator"))?;
	let head = std::str::from_utf8(&raw[..split]).map_err(|_| invalid("non-UTF-8 headers"))?;
	let body = &raw[split + 4..];
	let mut lines = head.split("\r\n");
	let status = lines.next().unwrap_or_default();
	if status.split_whitespace().nth(1) != Some("200") {
		return Err(invalid(&format!("status line {status:?}")));
	}
	let (mut length, mut chunked) = (None, false);
	for line in lines {
		let Some((name, value)) = line.split_once(':') else {
			continue;
		};
		let value = value.trim();
		if name.eq_ignore_ascii_case("content-length") {
			length = value.parse::<usize>().ok();
		} else if name.eq_ignore_ascii_case("transfer-encoding")
			&& value.to_ascii_lowercase().contains("chunked")
		{
			chunked = true;
		}
	}
	if chunked {
		return dechunk(body);
	}
	match length {
		Some(n) if body.len() < n => Err(io::ErrorKind::UnexpectedEof.into()),
		Some(n) => Ok(body[..n].to_vec()),
		None => Ok(body.to_vec()),
	}
}

/// Decode a chunked body (`size[;ext]\r\n data \r\n … 0\r\n`); trailers
/// ignored.
fn dechunk(mut body: &[u8]) -> io::Result<Vec<u8>> {
	let invalid = |m: &str| io::Error::new(io::ErrorKind::InvalidData, m.to_owned());
	let mut out = Vec::new();
	loop {
		let eol = body
			.windows(2)
			.position(|w| w == b"\r\n")
			.ok_or_else(|| invalid("chunk size line missing"))?;
		let line = std::str::from_utf8(&body[..eol]).map_err(|_| invalid("bad chunk size"))?;
		let size = usize::from_str_radix(line.split(';').next().unwrap_or_default().trim(), 16)
			.map_err(|_| invalid("bad chunk size"))?;
		body = &body[eol + 2..];
		if size == 0 {
			return Ok(out);
		}
		if body.len() < size + 2 {
			return Err(io::ErrorKind::UnexpectedEof.into());
		}
		out.extend_from_slice(&body[..size]);
		if &body[size..size + 2] != b"\r\n" {
			return Err(invalid("chunk not terminated"));
		}
		body = &body[size + 2..];
	}
}

/// The latest manager state; `None` draws nothing.
#[derive(Resource)]
pub struct LocalSlotsFeed {
	pub current: Option<LocalSlots>,
	rx:          Option<Receiver<Option<LocalSlots>>>,
}

impl Default for LocalSlotsFeed {
	fn default() -> Self {
		let url = std::env::var("RABID_LLAMA_MANAGER")
			.ok()
			.filter(|u| !u.trim().is_empty())
			.unwrap_or_else(|| DEFAULT_MANAGER.to_owned());
		match parse_target(&url) {
			Ok(target) => {
				let (tx, rx) = crossbeam_channel::unbounded();
				std::thread::spawn(move || poll_loop(&tx, &target));
				Self { current: None, rx: Some(rx) }
			},
			Err(why) => {
				warn!("local model slots disabled: RABID_LLAMA_MANAGER {why}");
				Self { current: None, rx: None }
			},
		}
	}
}

fn poll_loop(tx: &Sender<Option<LocalSlots>>, target: &Target) {
	loop {
		let state = get_body(target).ok().and_then(|body| parse_state(&body));
		// The receiver is gone when the app closes.
		if tx.send(state).is_err() {
			return;
		}
		std::thread::sleep(EVERY);
	}
}

pub fn poll_local_slots(mut feed: ResMut<LocalSlotsFeed>) {
	let Some(latest) = feed.rx.as_ref().and_then(|rx| rx.try_iter().last()) else {
		return;
	};
	if feed.current != latest {
		feed.current = latest;
	}
}

/// Does this pane's model run on the local rig? Provider `llama…` /
/// `local-llama`, or the id of the manager's active model.
pub fn is_local(session: &Session, slots: &LocalSlots) -> bool {
	let Some(model) = session.state.get("model") else {
		return false;
	};
	let provider = model
		.get("provider")
		.and_then(Value::as_str)
		.unwrap_or_default();
	provider.starts_with("llama")
		|| provider == "local-llama"
		|| model.get("id").and_then(Value::as_str) == Some(slots.model.as_str())
}

/// The slots plus how many open panes that use the local model are working.
pub struct LocalView<'a> {
	pub slots:       &'a LocalSlots,
	pub running:     usize,
}

/// `None` when nothing is known or no open pane uses the local model.
pub fn view<'a>(feed: &'a LocalSlotsFeed, sessions: &Sessions) -> Option<LocalView<'a>> {
	let slots = feed.current.as_ref()?;
	let (mut local_panes, mut running) = (0, 0);
	for s in sessions
		.map
		.values()
		.filter(|s| s.exited.is_none() && is_local(s, slots))
	{
		local_panes += 1;
		running += usize::from(s.busy());
	}
	(local_panes > 0).then_some(LocalView { slots, running })
}

/// One slot's line: `slot 0  15K / 156K  generating`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct BarRow {
	pub label: String,
	/// Percent of the slot's context in use, if both numbers are known.
	pub fill:  Option<u8>,
	pub text:  String,
	pub busy:  bool,
}

/// What the block shows, as text; also what decides a redraw.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Block {
	/// `local · qwen4-35b-a3b-uncensored · 2 slots`
	pub head:     String,
	pub rows:     Vec<BarRow>,
	pub queued:   Option<u64>,
	pub warnings: Vec<String>,
	/// More local panes work than there are slots.
	pub shared:   bool,
}

fn plural(n: u64, word: &str) -> String {
	format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

/// Tokens as `15K` (1024-based, as the context sizes are).
fn k(n: u64) -> String {
	if n >= 1024 {
		format!("{}K", (n as f64 / 1024.0).round())
	} else {
		n.to_string()
	}
}

pub fn block(view: &LocalView) -> Block {
	let s = view.slots;
	let rows = s
		.rows
		.iter()
		.map(|r| {
			let cap = r.n_ctx.or(s.context);
			let used = match (r.tokens, cap) {
				(Some(t), Some(c)) => format!("{} / {}", k(t), k(c)),
				(Some(t), None) => k(t),
				(None, Some(c)) => format!("? / {}", k(c)),
				(None, None) => "?".to_owned(),
			};
			BarRow {
				label: format!("slot {}", r.id),
				fill:  r
					.tokens
					.zip(cap.filter(|c| *c > 0))
					.map(|(t, c)| ((t as f64 / c as f64) * 100.0).round().clamp(0.0, 100.0) as u8),
				text:  format!("{used}  {}", if r.busy { "generating" } else { "idle" }),
				busy:  r.busy,
			}
		})
		.collect();
	let mut warnings = Vec::new();
	let shared = view.running as u64 > s.slots;
	if shared {
		warnings.push(format!(
			"{} local agents share {} — {}",
			view.running,
			plural(s.slots, "slot"),
			if s.slots == 1 {
				"they run one at a time".to_owned()
			} else {
				format!("only {} run at once", s.slots)
			}
		));
	}
	if let Some(asked) = s.slots_requested.filter(|r| *r > s.slots) {
		warnings.push(format!(
			"engine cut slots to {} (asked {asked}): their state did not fit VRAM",
			s.slots
		));
	}
	Block {
		head: format!("local · {} · {}", s.model, plural(s.slots, "slot")),
		rows,
		queued: s.queued.filter(|q| *q > 0),
		warnings,
		shared,
	}
}

/// Redraw key of the block.
pub fn key(block: &Block) -> u64 {
	let mut h = std::collections::hash_map::DefaultHasher::new();
	block.hash(&mut h);
	h.finish()
}

/// The chip a local pane shows after its model pill: text and whether it warns.
pub fn pane_chip(
	feed: &LocalSlotsFeed,
	block: Option<&Block>,
	session: &Session,
) -> Option<(String, bool)> {
	let (slots, block) = (feed.current.as_ref()?, block?);
	is_local(session, slots).then(|| chip(block, slots))
}

fn chip(block: &Block, slots: &LocalSlots) -> (String, bool) {
	let text = match slots.slots_requested.filter(|r| *r > slots.slots) {
		Some(asked) => format!("{}/{asked} slots", slots.slots),
		None => plural(slots.slots, "slot"),
	};
	if block.warnings.is_empty() {
		(text, false)
	} else if block.shared {
		(format!("{text} · shared"), true)
	} else {
		(text, true)
	}
}

/// The block in the agent hub: head, a context bar per slot, queued note,
/// warnings.
pub fn draw_block(commands: &mut Commands, parent: Entity, theme: &Theme, block: &Block) {
	let p = &theme.p;
	let warn = !block.warnings.is_empty();
	let card = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				row_gap: px(4),
				padding: UiRect::axes(px(12), px(10)),
				border: UiRect::left(px(3)),
				flex_shrink: 0.0,
				..default()
			},
			BackgroundColor(p.bg_inset),
			BorderColor::all(if warn { p.warn } else { p.hair }),
			crate::script::TestId("local-slots"),
			ChildOf(parent),
		))
		.id();
	let head = commands
		.spawn((
			Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
			ChildOf(card),
		))
		.id();
	commands.spawn((theme.mono_text(block.head.clone(), theme::SEG, p.fg), ChildOf(head)));
	if let Some(queued) = block.queued {
		commands.spawn((Node { flex_grow: 1.0, ..default() }, ChildOf(head)));
		commands.spawn((theme.mono_text(format!("queued {queued}"), 11.0, p.warn), ChildOf(head)));
	}
	for row in &block.rows {
		let line = commands
			.spawn((
				Node { column_gap: px(8), align_items: AlignItems::Center, ..default() },
				ChildOf(card),
			))
			.id();
		commands.spawn((
			Node { width: px(48), flex_shrink: 0.0, ..default() },
			theme.mono_text(row.label.clone(), 11.0, p.fg_muted),
			ChildOf(line),
		));
		let track = commands
			.spawn((
				Node { width: px(120), height: px(theme::CTXBAR), flex_shrink: 0.0, ..default() },
				BackgroundColor(p.wash),
				ChildOf(line),
			))
			.id();
		if let Some(fill) = row.fill {
			commands.spawn((
				Node { width: Val::Percent(f32::from(fill)), height: Val::Percent(100.0), ..default() },
				BackgroundColor(if row.busy { p.accent } else { p.fg_faint }),
				ChildOf(track),
			));
		}
		commands.spawn((
			theme.mono_text(row.text.clone(), 11.0, if row.busy { p.fg } else { p.fg_faint }),
			ChildOf(line),
		));
	}
	for warning in &block.warnings {
		commands.spawn((theme.mono_text(warning.clone(), 11.0, p.warn), ChildOf(card)));
	}
}

#[cfg(test)]
mod tests {
	use std::{
		io::{Read, Write},
		net::TcpListener,
	};

	use super::*;

	/// A real `GET /api/state` body from the llama manager.
	const STATE: &str = include_str!("../../../tests/ui/fixtures/llama-manager-state.json");

	#[test]
	fn parses_real_manager_state() {
		let s = parse_state(STATE.as_bytes()).expect("a loaded model with slots");
		assert_eq!(s.model, "qwen4-35b-a3b-uncensored");
		assert_eq!(s.slots, 2);
		assert_eq!(s.slots_requested, Some(2));
		assert_eq!(s.rows.len(), 2);
		assert_eq!(s.rows[0], SlotRow {
			id:     0,
			busy:   false,
			tokens: Some(0),
			n_ctx:  Some(160000),
		});
		assert_eq!((s.queued, s.context), (Some(0), Some(160000)));
	}

	#[test]
	fn no_slot_data_is_none() {
		assert!(parse_state(b"not json").is_none());
		// Nothing loaded: drop `slots` from the real state's loaded model.
		let mut v: Value = serde_json::from_str(STATE).unwrap();
		for m in v["models"].as_array_mut().unwrap() {
			if m["status"] == "loaded" {
				m.as_object_mut().unwrap().remove("slots");
			}
		}
		assert!(parse_state(v.to_string().as_bytes()).is_none());
		for m in v["models"].as_array_mut().unwrap() {
			m["status"] = "unloaded".into();
		}
		assert!(parse_state(v.to_string().as_bytes()).is_none());
	}

	fn view_of(slots: &LocalSlots, running: usize) -> LocalView<'_> {
		LocalView { slots, running }
	}

	#[test]
	fn block_shows_slots_and_fill() {
		let mut s = parse_state(STATE.as_bytes()).unwrap();
		// Slot fills as the manager reported them while two agents worked.
		s.rows[0].tokens = Some(15014);
		s.rows[1].tokens = Some(4014);
		let b = block(&view_of(&s, 1));
		assert_eq!(b.head, "local · qwen4-35b-a3b-uncensored · 2 slots");
		assert_eq!(b.rows[0].label, "slot 0");
		assert_eq!(b.rows[0].text, "15K / 156K  idle");
		assert_eq!(b.rows[0].fill, Some(9));
		assert_eq!(b.rows[1].text, "4K / 156K  idle");
		assert!(b.warnings.is_empty());
		assert_eq!(b.queued, None);
		assert_eq!(chip(&b, &s), ("2 slots".to_owned(), false));
	}

	#[test]
	fn warns_when_panes_outnumber_slots() {
		let mut s = parse_state(STATE.as_bytes()).unwrap();
		s.slots = 1;
		s.slots_requested = Some(1);
		s.rows.truncate(1);
		s.queued = Some(1);
		s.rows[0].busy = true;
		s.rows[0].tokens = Some(15014);
		let b = block(&view_of(&s, 2));
		assert_eq!(b.warnings, ["2 local agents share 1 slot — they run one at a time"]);
		assert_eq!(b.queued, Some(1));
		assert_eq!(b.rows[0].text, "15K / 156K  generating");
		assert_eq!(chip(&b, &s), ("1 slot · shared".to_owned(), true));
		// One working pane on one slot is fine.
		assert!(block(&view_of(&s, 1)).warnings.is_empty());
	}

	#[test]
	fn prefilling_slots_are_not_queued() {
		// Both slots took a request (still prefilling): two open requests, none queued.
		let mut s = parse_state(STATE.as_bytes()).unwrap();
		for row in &mut s.rows {
			row.busy = true;
		}
		s.queued = Some(0);
		let b = block(&view_of(&s, 2));
		assert_eq!(b.queued, None);
		assert!(b.rows.iter().all(|r| r.busy && !r.text.contains("queued")));
		assert!(!b.head.contains("queued"));
	}

	#[test]
	fn warns_when_engine_cut_slots() {
		let mut s = parse_state(STATE.as_bytes()).unwrap();
		s.slots_requested = Some(4);
		let b = block(&view_of(&s, 0));
		assert_eq!(b.warnings.len(), 1);
		assert!(b.warnings[0].starts_with("engine cut slots to 2 (asked 4)"));
		assert_eq!(chip(&b, &s), ("2/4 slots".to_owned(), true));
	}

	#[test]
	fn loopback_urls_only() {
		let t = parse_target("http://127.0.0.1:8090").unwrap();
		assert_eq!(
			(t.addr.to_string(), t.path.as_str()),
			("127.0.0.1:8090".to_owned(), "/api/state")
		);
		assert_eq!(parse_target("http://localhost:9/mgr/").unwrap().path, "/mgr/api/state");
		assert!(parse_target("http://example.com:8090").is_err());
		assert!(parse_target("http://192.168.1.5:8090").is_err());
		assert!(parse_target("https://127.0.0.1:8090").is_err());
	}

	/// Serve one canned response to the first connection.
	fn serve_once(response: Vec<u8>) -> Target {
		let listener = TcpListener::bind("127.0.0.1:0").unwrap();
		let port = listener.local_addr().unwrap().port();
		std::thread::spawn(move || {
			let (mut conn, _) = listener.accept().unwrap();
			let mut req = Vec::new();
			let mut buf = [0u8; 1024];
			while !req.ends_with(b"\r\n\r\n") {
				let n = conn.read(&mut buf).unwrap();
				assert!(n > 0, "request cut short");
				req.extend_from_slice(&buf[..n]);
			}
			let req = String::from_utf8_lossy(&req);
			assert!(req.starts_with("GET /api/state HTTP/1.0\r\n"), "{req}");
			assert!(req.contains("Connection: close"), "{req}");
			conn.write_all(&response).unwrap();
		});
		parse_target(&format!("http://127.0.0.1:{port}")).unwrap()
	}

	#[test]
	fn reads_content_length_body() {
		let mut resp = format!(
			"HTTP/1.1 200 OK\r\nServer: llama-vram-manager\r\nContent-Type: \
			 application/json\r\nContent-Length: {}\r\n\r\n",
			STATE.len()
		)
		.into_bytes();
		resp.extend_from_slice(STATE.as_bytes());
		let body = get_body(&serve_once(resp)).unwrap();
		assert_eq!(body, STATE.as_bytes());
		assert!(parse_state(&body).is_some());
	}

	#[test]
	fn reads_chunked_body() {
		let mut resp = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
		for chunk in STATE.as_bytes().chunks(4096) {
			resp.extend_from_slice(format!("{:x}\r\n", chunk.len()).as_bytes());
			resp.extend_from_slice(chunk);
			resp.extend_from_slice(b"\r\n");
		}
		resp.extend_from_slice(b"0\r\n\r\n");
		let body = get_body(&serve_once(resp)).unwrap();
		assert_eq!(body, STATE.as_bytes());
	}

	#[test]
	fn rejects_bad_responses() {
		// Not 200.
		assert!(get_body(&serve_once(b"HTTP/1.0 501 Unsupported\r\n\r\nno".to_vec())).is_err());
		// Body shorter than Content-Length.
		let short = b"HTTP/1.0 200 OK\r\nContent-Length: 50\r\n\r\n{}".to_vec();
		assert!(get_body(&serve_once(short)).is_err());
		// Truncated chunk.
		let cut = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n{}".to_vec();
		assert!(get_body(&serve_once(cut)).is_err());
	}
}
