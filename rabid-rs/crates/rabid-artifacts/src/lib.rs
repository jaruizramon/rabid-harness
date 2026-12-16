//! Visual artifacts a session produced: the data behind the artifact pane.
//!
//! Port of the discovery rules in
//! `packages/coding-agent/src/artifacts/collect.ts` (tool-call source) and
//! `packages/tui/src/tools/artifacts.ts` (file kinds), extended with live
//! `scene3d` scenes and glTF models. Engine-free: the UI decides how to render
//! each kind.
//!
//! Inputs are wire frames as JSON: transcript entries from `get_entries` and
//! live `tool_execution_start` / `tool_execution_end` events.

use std::{
	collections::HashMap,
	path::{Path, PathBuf},
};

use serde_json::Value;

/// How an artifact renders.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ArtifactKind {
	Image,
	Svg,
	Webpage,
	/// A `scene3d` build, rendered natively from its part list.
	Scene3d,
	/// A `.glb` / `.gltf` file.
	Model,
}

impl ArtifactKind {
	/// Kind of a file by extension (`visualArtifactKind` plus glTF), `None` for
	/// non-visual files.
	pub fn of_path(path: &Path) -> Option<Self> {
		let ext = path.extension()?.to_str()?.to_ascii_lowercase();
		Some(match ext.as_str() {
			"png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "avif" => Self::Image,
			"svg" => Self::Svg,
			"html" | "htm" | "xhtml" => Self::Webpage,
			"glb" | "gltf" => Self::Model,
			_ => return None,
		})
	}

	pub fn label(self) -> &'static str {
		match self {
			Self::Image => "image",
			Self::Svg => "svg",
			Self::Webpage => "web",
			Self::Scene3d => "3d",
			Self::Model => "model",
		}
	}
}

/// One displayable thing the session made.
#[derive(Debug, Clone)]
pub struct Artifact {
	/// Absolute path, or [`SCENE3D_LIVE_ID`] for a scene not yet emitted.
	pub id:       String,
	pub kind:     ArtifactKind,
	pub path:     Option<PathBuf>,
	/// Short name for chips: file name, or `scene3d`.
	pub title:    String,
	/// Bumped on every write/rebuild, so previews know to reload.
	pub revision: u64,
	/// A tool is building it right now (a running `scene3d` call).
	pub live:     bool,
	/// Tool that last touched it.
	pub tool:     Option<String>,
	/// For [`ArtifactKind::Scene3d`]: the latest `details` object of a `scene3d`
	/// result.
	pub scene:    Option<Value>,
	/// Live op text for scene builds ("massing", "city", …).
	pub op:       Option<String>,
	/// Order of first appearance, for stable chip order.
	pub seq:      u64,
}

/// Id of the session's scene before its first `emit` names a file.
pub const SCENE3D_LIVE_ID: &str = "scene3d:live";

/// Tools whose arguments or result details name files they wrote (`collect.ts`
/// `MUTATING_TOOLS`).
const MUTATING_TOOLS: &[&str] =
	&["write", "edit", "apply_patch", "ast_edit", "generate_image", "image_gen"];

/// All artifacts of one session, in order of appearance.
#[derive(Debug, Default)]
pub struct ArtifactStore {
	cwd:            PathBuf,
	items:          HashMap<String, Artifact>,
	next_seq:       u64,
	/// Running tool calls by id: (tool name, args).
	running:        HashMap<String, (String, Value)>,
	/// Bumped on any change; the UI re-renders when it moves.
	pub generation: u64,
	/// Artifacts added since the user last looked (badge on the toggle).
	pub unseen:     usize,
}

impl ArtifactStore {
	pub fn new(cwd: impl Into<PathBuf>) -> Self {
		Self { cwd: cwd.into(), ..Self::default() }
	}

	/// Artifacts in order of first appearance.
	pub fn list(&self) -> Vec<&Artifact> {
		let mut items: Vec<_> = self.items.values().collect();
		items.sort_by_key(|a| a.seq);
		items
	}

	pub fn get(&self, id: &str) -> Option<&Artifact> {
		self.items.get(id)
	}

	pub fn is_empty(&self) -> bool {
		self.items.is_empty()
	}

	/// Paths worth watching for out-of-band rewrites (`bash`/`eval` scripts).
	pub fn watched_paths(&self) -> Vec<PathBuf> {
		self.items.values().filter_map(|a| a.path.clone()).collect()
	}

	/// Rebuild from a full transcript (`get_entries` result `entries`), e.g. on
	/// resume.
	pub fn load_entries(&mut self, entries: &[Value]) {
		let mut calls: HashMap<String, (String, Value)> = HashMap::new();
		for entry in entries {
			let Some(message) = entry.get("message") else {
				continue;
			};
			match message.get("role").and_then(Value::as_str) {
				Some("assistant") => {
					for block in message
						.get("content")
						.and_then(Value::as_array)
						.into_iter()
						.flatten()
					{
						if block.get("type").and_then(Value::as_str) == Some("toolCall") {
							let id = str_field(block, "id").unwrap_or_default().to_owned();
							let name = str_field(block, "name").unwrap_or_default().to_owned();
							let args = block.get("arguments").cloned().unwrap_or(Value::Null);
							calls.insert(id, (name, args));
						}
					}
				},
				Some("toolResult") => {
					let call_id = str_field(message, "toolCallId").unwrap_or_default();
					let name = str_field(message, "toolName").map(str::to_owned);
					let (call_name, args) = calls.get(call_id).cloned().unwrap_or_default();
					let name = name.unwrap_or(call_name);
					let is_error = message
						.get("isError")
						.and_then(Value::as_bool)
						.unwrap_or(false);
					self.apply_result(&name, &args, message, is_error);
				},
				_ => {},
			}
		}
		self.unseen = 0;
	}

	/// `tool_execution_start`.
	pub fn on_tool_start(&mut self, call_id: &str, name: &str, args: &Value) {
		self
			.running
			.insert(call_id.to_owned(), (name.to_owned(), args.clone()));
		if name == "scene3d" {
			let op = str_field(args, "op").map(str::to_owned);
			let id = self.scene_id();
			let artifact = self.upsert(id, ArtifactKind::Scene3d, None, name);
			artifact.live = true;
			artifact.op = op;
			self.generation += 1;
		}
	}

	/// `tool_execution_end`. `result` is the frame's `result` (`{content,
	/// details}`).
	pub fn on_tool_end(&mut self, call_id: &str, name: &str, result: &Value, is_error: bool) {
		let args = self
			.running
			.remove(call_id)
			.map(|(_, args)| args)
			.unwrap_or(Value::Null);
		self.apply_result(name, &args, result, is_error);
	}

	/// A watched file changed on disk.
	pub fn on_file_changed(&mut self, path: &Path) {
		let key = path.to_string_lossy().into_owned();
		if let Some(artifact) = self.items.get_mut(&key) {
			artifact.revision += 1;
			self.generation += 1;
		}
	}

	/// The user looked at the pane.
	pub fn mark_seen(&mut self) {
		self.unseen = 0;
	}

	fn scene_id(&self) -> String {
		// Once emitted, the scene lives under its html path; keep updating that
		// one.
		self
			.items
			.values()
			.filter(|a| a.kind == ArtifactKind::Scene3d)
			.max_by_key(|a| a.seq)
			.map_or_else(|| SCENE3D_LIVE_ID.to_owned(), |a| a.id.clone())
	}

	fn apply_result(&mut self, name: &str, args: &Value, result: &Value, is_error: bool) {
		let details = result.get("details").unwrap_or(&Value::Null);
		if name == "scene3d" {
			let id = self.scene_id();
			let has_parts = details.get("parts").and_then(Value::as_array).is_some();
			if let Some(artifact) = self.items.get_mut(&id) {
				artifact.live = false;
			}
			if is_error || !has_parts {
				self.generation += 1;
				return;
			}
			let emitted = str_field(details, "path").map(|p| self.resolve(p));
			let mut id = id;
			if let Some(path) = &emitted {
				let path_id = path.to_string_lossy().into_owned();
				if id == SCENE3D_LIVE_ID {
					// First emit: the live scene takes its file's identity.
					if let Some(mut artifact) = self.items.remove(SCENE3D_LIVE_ID) {
						artifact.id.clone_from(&path_id);
						artifact.path = Some(path.clone());
						artifact.title = file_name(path);
						self.items.insert(path_id.clone(), artifact);
					}
				}
				id = path_id;
			}
			let artifact = self.upsert(id, ArtifactKind::Scene3d, emitted, name);
			artifact.scene = Some(details.clone());
			artifact.live = false;
			artifact.revision += 1;
			self.generation += 1;
			return;
		}
		if is_error || !MUTATING_TOOLS.contains(&name) {
			return;
		}
		for path in written_paths(args, details) {
			let path = self.resolve(&path);
			let Some(kind) = ArtifactKind::of_path(&path) else {
				continue;
			};
			let id = path.to_string_lossy().into_owned();
			let artifact = self.upsert(id, kind, Some(path), name);
			artifact.revision += 1;
			self.generation += 1;
		}
	}

	fn upsert(
		&mut self,
		id: String,
		kind: ArtifactKind,
		path: Option<PathBuf>,
		tool: &str,
	) -> &mut Artifact {
		let seq = &mut self.next_seq;
		let unseen = &mut self.unseen;
		self.items.entry(id.clone()).or_insert_with(|| {
			*seq += 1;
			*unseen += 1;
			Artifact {
				title: path
					.as_deref()
					.map_or_else(|| "scene3d".to_owned(), file_name),
				id: id.clone(),
				kind,
				path: path.clone(),
				revision: 0,
				live: false,
				tool: None,
				scene: None,
				op: None,
				seq: *seq,
			}
		});
		let artifact = self.items.get_mut(&id).expect("inserted above");
		artifact.tool = Some(tool.to_owned());
		if path.is_some() {
			artifact.path = path;
		}
		artifact
	}

	fn resolve(&self, path: &str) -> PathBuf {
		let path = Path::new(path);
		if path.is_absolute() {
			path.to_path_buf()
		} else {
			self.cwd.join(path)
		}
	}
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
	value.get(key).and_then(Value::as_str)
}

fn file_name(path: &Path) -> String {
	path
		.file_name()
		.map_or_else(|| path.to_string_lossy().into_owned(), |n| n.to_string_lossy().into_owned())
}

/// Paths a mutating tool wrote: result detail fields first
/// (`pathsFromResultDetails`), then args.
fn written_paths(args: &Value, details: &Value) -> Vec<String> {
	let mut out = Vec::new();
	for key in ["resolvedPath", "mediaPath", "path", "filePath", "outputPath"] {
		if let Some(p) = str_field(details, key) {
			out.push(p.to_owned());
		}
	}
	for key in ["imagePaths", "paths", "files"] {
		for item in details
			.get(key)
			.and_then(Value::as_array)
			.into_iter()
			.flatten()
		{
			if let Some(p) = item.as_str() {
				out.push(p.to_owned());
			} else if let Some(p) = item.get("path").and_then(Value::as_str) {
				out.push(p.to_owned());
			}
		}
	}
	if out.is_empty() {
		for key in ["path", "file_path", "filePath"] {
			if let Some(p) = str_field(args, key) {
				out.push(p.to_owned());
			}
		}
	}
	out.dedup();
	out
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;

	#[test]
	fn write_of_html_is_a_webpage() {
		let mut store = ArtifactStore::new("/work");
		store.on_tool_start("c1", "write", &json!({"path": "site/index.html"}));
		store.on_tool_end(
			"c1",
			"write",
			&json!({"details": {"resolvedPath": "/work/site/index.html"}}),
			false,
		);
		let list = store.list();
		assert_eq!(list.len(), 1);
		assert_eq!(list[0].kind, ArtifactKind::Webpage);
		assert_eq!(list[0].title, "index.html");
		assert_eq!(store.unseen, 1);
		store.on_tool_end(
			"c2",
			"edit",
			&json!({"details": {"resolvedPath": "/work/site/index.html"}}),
			false,
		);
		assert_eq!(store.list()[0].revision, 2);
	}

	#[test]
	fn non_visual_and_failed_writes_are_ignored() {
		let mut store = ArtifactStore::new("/work");
		store.on_tool_end("c1", "write", &json!({"details": {"resolvedPath": "/work/a.rs"}}), false);
		store.on_tool_end("c2", "write", &json!({"details": {"resolvedPath": "/work/a.png"}}), true);
		store.on_tool_end("c3", "read", &json!({"details": {"path": "/work/b.png"}}), false);
		assert!(store.is_empty());
	}

	#[test]
	fn scene3d_is_live_then_takes_its_emitted_path() {
		let mut store = ArtifactStore::new("/work");
		store.on_tool_start("s1", "scene3d", &json!({"op": "massing"}));
		assert!(store.get(SCENE3D_LIVE_ID).unwrap().live);
		let parts = json!([{"tag": "a", "shape": "box", "x": 0, "y": 0, "z": 0, "w": 1, "h": 1, "d": 1, "material": "stone"}]);
		store.on_tool_end("s1", "scene3d", &json!({"details": {"parts": parts}}), false);
		let scene = store.get(SCENE3D_LIVE_ID).unwrap();
		assert!(!scene.live);
		assert_eq!(scene.revision, 1);
		store.on_tool_start("s2", "scene3d", &json!({"op": "emit"}));
		store.on_tool_end(
			"s2",
			"scene3d",
			&json!({"details": {"parts": parts, "path": "scene3d.html"}}),
			false,
		);
		assert!(store.get(SCENE3D_LIVE_ID).is_none());
		let emitted = store.get("/work/scene3d.html").unwrap();
		assert_eq!(emitted.kind, ArtifactKind::Scene3d);
		assert_eq!(emitted.revision, 2);
		assert_eq!(store.list().len(), 1);
		// Later builds keep updating the emitted scene.
		store.on_tool_start("s3", "scene3d", &json!({"op": "part"}));
		assert!(store.get("/work/scene3d.html").unwrap().live);
	}

	#[test]
	fn transcript_load_finds_tool_writes() {
		let mut store = ArtifactStore::new("/work");
		let entries = vec![
			json!({"type": "message", "message": {"role": "assistant", "content": [
				{"type": "toolCall", "id": "t1", "name": "generate_image", "arguments": {}}]}}),
			json!({"type": "message", "message": {"role": "toolResult", "toolCallId": "t1", "toolName": "generate_image",
				"details": {"imagePaths": ["/tmp/x.png"]}}}),
		];
		store.load_entries(&entries);
		assert_eq!(store.list()[0].kind, ArtifactKind::Image);
		assert_eq!(store.unseen, 0);
	}
}
