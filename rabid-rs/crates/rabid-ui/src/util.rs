//! Small helpers shared by the views.

use std::path::Path;

use serde_json::Value;

/// Visible text of a message `content` (string or block array), like
/// web-client.js `textOf`.
pub fn text_of(content: &Value) -> String {
	match content {
		Value::String(s) => s.clone(),
		Value::Array(blocks) => blocks
			.iter()
			.filter_map(|b| match b.get("type").and_then(Value::as_str) {
				Some("text") => b.get("text").and_then(Value::as_str).map(str::to_owned),
				_ => None,
			})
			.collect::<Vec<_>>()
			.join("\n"),
		Value::Object(_) => content
			.get("text")
			.and_then(Value::as_str)
			.unwrap_or_default()
			.to_owned(),
		_ => String::new(),
	}
}

/// `~/…` for paths under the home directory (`shortPath`).
pub fn short_path(path: &Path) -> String {
	let text = path.to_string_lossy().into_owned();
	match std::env::var("HOME") {
		Ok(home) if !home.is_empty() && text.starts_with(&home) => {
			format!("~{}", &text[home.len()..])
		},
		_ => text,
	}
}

/// `fmtTokens`: 1234 → 1.2k, 1234567 → 1.2M.
pub fn fmt_tokens(n: f64) -> String {
	if n >= 1e6 {
		format!("{:.1}M", n / 1e6)
	} else if n >= 1e3 {
		format!("{:.1}k", n / 1e3)
	} else {
		format!("{n:.0}")
	}
}

/// Open a URL or file with the desktop's default handler (the app itself embeds
/// no browser).
pub fn open_external(target: &str) {
	#[cfg(target_os = "macos")]
	let program = "open";
	#[cfg(target_os = "windows")]
	let program = "explorer";
	#[cfg(not(any(target_os = "macos", target_os = "windows")))]
	let program = "xdg-open";
	let _ = std::process::Command::new(program).arg(target).spawn();
}

/// First `max` lines of `text`, with a count of the rest.
pub fn clip_lines(text: &str, max: usize) -> (String, usize) {
	let lines: Vec<&str> = text.lines().collect();
	if lines.len() <= max {
		return (text.trim_end().to_owned(), 0);
	}
	(lines[..max].join("\n"), lines.len() - max)
}

/// One-line summary of tool arguments for a tool card header.
pub fn tool_summary(name: &str, args: &Value) -> String {
	let pick = |keys: &[&str]| {
		keys
			.iter()
			.find_map(|k| args.get(*k).and_then(Value::as_str))
			.map(str::to_owned)
	};
	let summary = match name {
		"bash" => pick(&["command"]),
		"read" | "write" | "edit" | "ast_edit" => pick(&["path", "file_path"]),
		"grep" | "ast_grep" => pick(&["pattern"]),
		"glob" | "find" => pick(&["pattern", "glob"]),
		"fetch" | "web_fetch" => pick(&["url"]),
		"task" => pick(&["description", "prompt"]),
		"scene3d" => pick(&["op"]).map(|op| format!("op {op}")),
		_ => None,
	}
	.or_else(|| pick(&["path", "command", "query", "pattern", "url", "description"]));
	let summary = summary.unwrap_or_default().replace('\n', " ");
	if summary.chars().count() > 90 {
		format!("{}…", summary.chars().take(89).collect::<String>())
	} else {
		summary
	}
}
