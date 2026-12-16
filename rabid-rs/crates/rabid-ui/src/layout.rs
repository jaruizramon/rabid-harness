//! User-splittable panes: the model of `SplitHost` in web-client.js.
//!
//! The window is a binary tree of splits whose leaves are panes. A pane shows a
//! conversation, the artifacts of a conversation, or a placeholder to start
//! one. Dividers resize; double-click resets to 50/50. The tree is persisted in
//! `~/.rabid/desktop/layout.json`.

use std::{collections::HashMap, path::PathBuf};

use bevy::prelude::*;
use serde_json::{Value, json};

use crate::{
	session::{SessionId, Sessions},
	theme::MAX_CHAT_PANES,
};

pub type PaneId = u64;
pub type NodeId = u64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dir {
	/// Children side by side ("Split right").
	H,
	/// Children stacked ("Split down").
	V,
}

#[derive(Debug, Clone, PartialEq)]
pub enum PaneContent {
	Chat {
		session: SessionId,
	},
	/// Artifacts of a conversation; `pinned` keeps one artifact instead of
	/// following the newest.
	Artifacts {
		session: SessionId,
		pinned:  Option<String>,
	},
	/// Pick a directory and start or continue a session there.
	Placeholder {
		cwd: PathBuf,
	},
}

#[derive(Debug, Clone)]
pub enum LayoutNode {
	Pane(PaneId),
	Split { dir: Dir, ratio: f32, a: NodeId, b: NodeId },
}

#[derive(Resource, Debug)]
pub struct Layout {
	pub nodes:            HashMap<NodeId, LayoutNode>,
	pub panes:            HashMap<PaneId, PaneContent>,
	pub root:             NodeId,
	pub focus:            PaneId,
	next:                 u64,
	/// Bumped on structural change (full UI rebuild).
	pub generation:       u64,
	/// Bumped when only ratios moved.
	pub ratio_generation: u64,
}

impl Layout {
	pub fn single(content: PaneContent) -> Self {
		let mut layout = Self {
			nodes:            HashMap::new(),
			panes:            HashMap::new(),
			root:             0,
			focus:            0,
			next:             0,
			generation:       1,
			ratio_generation: 0,
		};
		let (node, pane) = layout.new_pane(content);
		layout.root = node;
		layout.focus = pane;
		layout
	}

	fn id(&mut self) -> u64 {
		self.next += 1;
		self.next
	}

	fn new_pane(&mut self, content: PaneContent) -> (NodeId, PaneId) {
		let pane = self.id();
		let node = self.id();
		self.panes.insert(pane, content);
		self.nodes.insert(node, LayoutNode::Pane(pane));
		(node, pane)
	}

	pub fn node_of_pane(&self, pane: PaneId) -> Option<NodeId> {
		self
			.nodes
			.iter()
			.find_map(|(id, n)| matches!(n, LayoutNode::Pane(p) if *p == pane).then_some(*id))
	}

	fn parent_of(&self, node: NodeId) -> Option<NodeId> {
		self.nodes.iter().find_map(|(id, n)| match n {
			LayoutNode::Split { a, b, .. } if *a == node || *b == node => Some(*id),
			_ => None,
		})
	}

	pub fn chat_panes(&self) -> usize {
		self
			.panes
			.values()
			.filter(|c| matches!(c, PaneContent::Chat { .. } | PaneContent::Placeholder { .. }))
			.count()
	}

	/// Panes in reading order (left-to-right, top-to-bottom), for `Ctrl+1…9`.
	pub fn ordered_panes(&self) -> Vec<PaneId> {
		let mut out = Vec::new();
		self.walk(self.root, &mut out);
		out
	}

	fn walk(&self, node: NodeId, out: &mut Vec<PaneId>) {
		match self.nodes.get(&node) {
			Some(LayoutNode::Pane(p)) => out.push(*p),
			Some(LayoutNode::Split { a, b, .. }) => {
				let (a, b) = (*a, *b);
				self.walk(a, out);
				self.walk(b, out);
			},
			None => {},
		}
	}

	/// Replace pane `pane` with a split holding it and a new pane. Returns the
	/// new pane.
	pub fn split(&mut self, pane: PaneId, dir: Dir, content: PaneContent) -> Option<PaneId> {
		let is_chat = matches!(content, PaneContent::Chat { .. } | PaneContent::Placeholder { .. });
		if is_chat && self.chat_panes() >= MAX_CHAT_PANES {
			return None;
		}
		let node = self.node_of_pane(pane)?;
		let old = self.nodes.remove(&node)?;
		let moved = self.id();
		self.nodes.insert(moved, old);
		let (fresh, new_pane) = self.new_pane(content);
		self
			.nodes
			.insert(node, LayoutNode::Split { dir, ratio: 0.5, a: moved, b: fresh });
		self.generation += 1;
		Some(new_pane)
	}

	/// Collapse a pane into its sibling. The last pane never closes.
	pub fn close(&mut self, pane: PaneId) -> Option<PaneContent> {
		let node = self.node_of_pane(pane)?;
		let parent = self.parent_of(node)?;
		let Some(LayoutNode::Split { a, b, .. }) = self.nodes.get(&parent).cloned() else {
			return None;
		};
		let sibling = if a == node { b } else { a };
		let sibling_node = self.nodes.remove(&sibling)?;
		self.nodes.insert(parent, sibling_node);
		self.nodes.remove(&node);
		let content = self.panes.remove(&pane);
		if self.focus == pane {
			self.focus = self.ordered_panes().first().copied().unwrap_or(0);
		}
		self.generation += 1;
		content
	}

	pub fn set_ratio(&mut self, split: NodeId, ratio: f32) {
		if let Some(LayoutNode::Split { ratio: r, .. }) = self.nodes.get_mut(&split) {
			*r = ratio.clamp(0.1, 0.9);
			self.ratio_generation += 1;
		}
	}

	pub fn ratio(&self, split: NodeId) -> f32 {
		match self.nodes.get(&split) {
			Some(LayoutNode::Split { ratio, .. }) => *ratio,
			_ => 0.5,
		}
	}

	pub fn set_content(&mut self, pane: PaneId, content: PaneContent) {
		self.panes.insert(pane, content);
		self.generation += 1;
	}

	/// The artifact pane following `session`, if one is open.
	pub fn artifacts_pane_of(&self, session: SessionId) -> Option<PaneId> {
		self.panes.iter().find_map(|(id, c)| {
			matches!(c, PaneContent::Artifacts { session: s, .. } if *s == session).then_some(*id)
		})
	}

	/// The session a pane belongs to (chat or artifacts).
	pub fn session_of(&self, pane: PaneId) -> Option<SessionId> {
		match self.panes.get(&pane)? {
			PaneContent::Chat { session } | PaneContent::Artifacts { session, .. } => Some(*session),
			PaneContent::Placeholder { .. } => None,
		}
	}

	/// The chat pane showing `session`.
	pub fn chat_pane_of(&self, session: SessionId) -> Option<PaneId> {
		self.ordered_panes().into_iter().find(
			|p| matches!(self.panes.get(p), Some(PaneContent::Chat { session: s }) if *s == session),
		)
	}

	/// `Ctrl+.`: open or close the artifact pane of the focused conversation.
	pub fn toggle_artifacts(&mut self) {
		let Some(session) = self.session_of(self.focus) else {
			return;
		};
		if let Some(existing) = self.artifacts_pane_of(session) {
			self.close(existing);
			if let Some(chat) = self.chat_pane_of(session) {
				self.focus = chat;
			}
			return;
		}
		let Some(chat) = self.chat_pane_of(session) else {
			return;
		};
		if let Some(pane) = self.split(chat, Dir::H, PaneContent::Artifacts { session, pinned: None })
		{
			// The conversation keeps a little more room than its artifacts.
			if let Some(parent) = self.node_of_pane(pane).and_then(|n| self.parent_of(n)) {
				self.set_ratio(parent, 0.55);
			}
		}
	}

	// ── persistence ──

	fn node_json(&self, node: NodeId, sessions: &Sessions) -> Value {
		match self.nodes.get(&node) {
			Some(LayoutNode::Pane(p)) => match self.panes.get(p) {
				Some(PaneContent::Chat { session }) | Some(PaneContent::Artifacts { session, .. }) => {
					let kind = if matches!(self.panes.get(p), Some(PaneContent::Chat { .. })) {
						"chat"
					} else {
						"artifacts"
					};
					let s = sessions.get(*session);
					json!({"t": "pane", "kind": kind,
						"cwd": s.map(|s| s.cwd.to_string_lossy().into_owned()),
						"sessionFile": s.and_then(|s| s.session_file())})
				},
				Some(PaneContent::Placeholder { cwd }) => {
					json!({"t": "pane", "kind": "placeholder", "cwd": cwd})
				},
				None => json!({"t": "pane", "kind": "placeholder"}),
			},
			Some(LayoutNode::Split { dir, ratio, a, b }) => json!({
				"t": "split", "d": if *dir == Dir::H { "h" } else { "v" }, "r": ratio,
				"a": self.node_json(*a, sessions), "b": self.node_json(*b, sessions),
			}),
			None => Value::Null,
		}
	}

	pub fn to_json(&self, sessions: &Sessions) -> Value {
		self.node_json(self.root, sessions)
	}
}

/// Saved layout location.
pub fn layout_file() -> Option<PathBuf> {
	let home = std::env::var_os("RABID_HOME")
		.map(PathBuf::from)
		.or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".rabid")))?;
	Some(home.join("desktop").join("layout.json"))
}

/// Where a workspace's last state is kept: one file per set of launch
/// directories, under `~/.rabid/desktop/workspaces/` (nothing is written into
/// the project).
pub fn workspace_file(dirs: &[PathBuf]) -> Option<PathBuf> {
	if dirs.is_empty() {
		return None;
	}
	let mut keys: Vec<String> = dirs
		.iter()
		.map(|d| d.to_string_lossy().into_owned())
		.collect();
	keys.sort();
	// FNV-1a: stable across builds, unlike the std hasher.
	let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
	for byte in keys.join("\n").bytes() {
		hash ^= u64::from(byte);
		hash = hash.wrapping_mul(0x0100_0000_01b3);
	}
	Some(
		layout_file()?
			.parent()?
			.join("workspaces")
			.join(format!("{hash:016x}.json")),
	)
}

/// Save the layout (panes, splits, each pane's conversation file) as the last
/// layout, and as `workspace`'s when the app was opened on directories.
pub fn save(layout: &Layout, sessions: &Sessions, workspace: Option<&std::path::Path>) {
	let tree = layout.to_json(sessions);
	let bytes = serde_json::to_vec_pretty(&tree).unwrap_or_default();
	for file in layout_file()
		.into_iter()
		.chain(workspace.map(std::path::Path::to_path_buf))
	{
		if let Some(dir) = file.parent() {
			let _ = std::fs::create_dir_all(dir);
		}
		// Write then rename: a crash mid-write keeps the previous state.
		let tmp = file.with_extension("json.tmp");
		if std::fs::write(&tmp, &bytes).is_ok() {
			let _ = std::fs::rename(&tmp, &file);
		}
	}
}

/// A saved pane, to be reopened by the app (sessions are resumed from their
/// files).
#[derive(Debug, Clone)]
pub enum SavedNode {
	Pane { kind: String, cwd: Option<PathBuf>, session_file: Option<String> },
	Split { dir: Dir, ratio: f32, a: Box<SavedNode>, b: Box<SavedNode> },
}

pub fn load_saved() -> Option<SavedNode> {
	load_saved_from(&layout_file()?)
}

pub fn load_saved_from(file: &std::path::Path) -> Option<SavedNode> {
	let text = std::fs::read_to_string(file).ok()?;
	parse_saved(&serde_json::from_str(&text).ok()?)
}

fn parse_saved(v: &Value) -> Option<SavedNode> {
	match v.get("t")?.as_str()? {
		"pane" => Some(SavedNode::Pane {
			kind:         v
				.get("kind")
				.and_then(Value::as_str)
				.unwrap_or("placeholder")
				.to_owned(),
			cwd:          v.get("cwd").and_then(Value::as_str).map(PathBuf::from),
			session_file: v
				.get("sessionFile")
				.and_then(Value::as_str)
				.map(str::to_owned),
		}),
		"split" => Some(SavedNode::Split {
			dir:   if v.get("d").and_then(Value::as_str) == Some("v") {
				Dir::V
			} else {
				Dir::H
			},
			ratio: v.get("r").and_then(Value::as_f64).unwrap_or(0.5) as f32,
			a:     Box::new(parse_saved(v.get("a")?)?),
			b:     Box::new(parse_saved(v.get("b")?)?),
		}),
		_ => None,
	}
}

impl Layout {
	/// Rebuild a saved tree; `open` turns each saved chat pane into a session
	/// (or `None` → placeholder).
	pub fn from_saved(
		saved: &SavedNode,
		open: &mut dyn FnMut(&Option<PathBuf>, &Option<String>) -> Option<SessionId>,
	) -> Self {
		let mut layout = Self {
			nodes:            HashMap::new(),
			panes:            HashMap::new(),
			root:             0,
			focus:            0,
			next:             0,
			generation:       1,
			ratio_generation: 0,
		};
		// Artifact panes refer to the chat of the same session file; resolve
		// after chats exist.
		let mut by_file: HashMap<String, SessionId> = HashMap::new();
		layout.root = layout.build(saved, open, &mut by_file, true);
		layout.root = layout.build_fix_artifacts(layout.root, saved, &by_file);
		layout.focus = layout
			.ordered_panes()
			.into_iter()
			.find(|p| matches!(layout.panes.get(p), Some(PaneContent::Chat { .. })))
			.or_else(|| layout.ordered_panes().first().copied())
			.unwrap_or(0);
		layout
	}

	fn build(
		&mut self,
		saved: &SavedNode,
		open: &mut dyn FnMut(&Option<PathBuf>, &Option<String>) -> Option<SessionId>,
		by_file: &mut HashMap<String, SessionId>,
		chats: bool,
	) -> NodeId {
		match saved {
			SavedNode::Pane { kind, cwd, session_file } => {
				let home = || {
					std::env::var_os("HOME")
						.map(PathBuf::from)
						.unwrap_or_else(|| PathBuf::from("/"))
				};
				let content = if kind == "chat" && chats {
					match open(cwd, session_file) {
						Some(session) => {
							if let Some(file) = session_file {
								by_file.insert(file.clone(), session);
							}
							PaneContent::Chat { session }
						},
						None => PaneContent::Placeholder { cwd: cwd.clone().unwrap_or_else(home) },
					}
				} else {
					// Artifacts are resolved in `build_fix_artifacts`; hold a
					// placeholder for now.
					PaneContent::Placeholder { cwd: cwd.clone().unwrap_or_else(home) }
				};
				self.new_pane(content).0
			},
			SavedNode::Split { dir, ratio, a, b } => {
				let a = self.build(a, open, by_file, chats);
				let b = self.build(b, open, by_file, chats);
				let id = self.id();
				self
					.nodes
					.insert(id, LayoutNode::Split { dir: *dir, ratio: *ratio, a, b });
				id
			},
		}
	}

	fn build_fix_artifacts(
		&mut self,
		node: NodeId,
		saved: &SavedNode,
		by_file: &HashMap<String, SessionId>,
	) -> NodeId {
		match (self.nodes.get(&node).cloned(), saved) {
			(Some(LayoutNode::Pane(pane)), SavedNode::Pane { kind, session_file, .. })
				if kind == "artifacts" =>
			{
				match session_file.as_ref().and_then(|f| by_file.get(f)) {
					Some(session) => {
						self
							.panes
							.insert(pane, PaneContent::Artifacts { session: *session, pinned: None });
					},
					None => {
						// Its conversation did not come back: drop the pane by
						// collapsing it later.
						self.panes.remove(&pane);
						self.nodes.remove(&node);
						return 0;
					},
				}
				node
			},
			(Some(LayoutNode::Split { dir, ratio, a, b }), SavedNode::Split { a: sa, b: sb, .. }) => {
				let a2 = self.build_fix_artifacts(a, sa, by_file);
				let b2 = self.build_fix_artifacts(b, sb, by_file);
				match (a2, b2) {
					(0, 0) => {
						self.nodes.remove(&node);
						0
					},
					(0, keep) | (keep, 0) => {
						self.nodes.remove(&node);
						keep
					},
					(a2, b2) => {
						self
							.nodes
							.insert(node, LayoutNode::Split { dir, ratio, a: a2, b: b2 });
						node
					},
				}
			},
			_ => node,
		}
	}
}

#[cfg(test)]
mod tests {

	#[test]
	fn workspace_state_round_trips() {
		let home = std::env::temp_dir().join(format!("rabid-ws-{}", std::process::id()));
		// SAFETY: only this test reads RABID_HOME.
		unsafe { std::env::set_var("RABID_HOME", &home) };
		let a = PathBuf::from("/srv/one");
		let b = PathBuf::from("/srv/two");
		let file = workspace_file(&[a.clone(), b.clone()]).unwrap();
		assert_eq!(
			Some(file.clone()),
			workspace_file(&[b.clone(), a.clone()]),
			"order does not matter"
		);
		assert_ne!(Some(file.clone()), workspace_file(&[a.clone()]));
		assert!(file.starts_with(home.join("desktop").join("workspaces")));
		assert!(workspace_file(&[]).is_none());

		let mut layout = Layout::single(PaneContent::Placeholder { cwd: a.clone() });
		let focus = layout.focus;
		layout.split(focus, Dir::V, PaneContent::Placeholder { cwd: b.clone() });
		save(&layout, &Sessions::default(), Some(&file));
		match load_saved_from(&file) {
			Some(SavedNode::Split { dir: Dir::V, a: first, b: second, .. }) => {
				assert!(matches!(*first, SavedNode::Pane { cwd: Some(ref c), .. } if *c == a));
				assert!(matches!(*second, SavedNode::Pane { cwd: Some(ref c), .. } if *c == b));
			},
			other => panic!("{other:?}"),
		}
		assert!(load_saved().is_some(), "also saved as the last layout");
		std::fs::remove_dir_all(&home).ok();
	}

	use super::*;

	#[test]
	fn split_close_and_cap() {
		let mut l = Layout::single(PaneContent::Chat { session: 1 });
		let first = l.focus;
		let second = l
			.split(first, Dir::H, PaneContent::Chat { session: 2 })
			.unwrap();
		assert_eq!(l.ordered_panes(), vec![first, second]);
		let third = l
			.split(second, Dir::V, PaneContent::Chat { session: 3 })
			.unwrap();
		l.split(third, Dir::V, PaneContent::Chat { session: 4 })
			.unwrap();
		assert!(
			l.split(first, Dir::H, PaneContent::Chat { session: 5 })
				.is_none(),
			"four chat panes max"
		);
		// Artifact panes do not count toward the cap.
		assert!(
			l.split(first, Dir::H, PaneContent::Artifacts { session: 1, pinned: None })
				.is_some()
		);
		assert_eq!(l.close(second), Some(PaneContent::Chat { session: 2 }));
		assert_eq!(l.panes.len(), 4);
		let only = Layout::single(PaneContent::Chat { session: 1 });
		let mut only = only;
		let p = only.focus;
		assert!(only.close(p).is_none(), "last pane stays");
	}

	#[test]
	fn toggle_artifacts_opens_and_closes_beside_chat() {
		let mut l = Layout::single(PaneContent::Chat { session: 7 });
		l.toggle_artifacts();
		assert!(l.artifacts_pane_of(7).is_some());
		assert_eq!(l.ordered_panes().len(), 2);
		l.toggle_artifacts();
		assert!(l.artifacts_pane_of(7).is_none());
		assert_eq!(l.ordered_panes().len(), 1);
	}
}
