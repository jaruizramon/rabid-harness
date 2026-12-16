//! Reload previews when an artifact file changes outside the agent's tools
//! (`bash`/`eval` scripts), via a debounced file watcher.

use std::{
	collections::HashSet,
	path::PathBuf,
	time::{Duration, Instant},
};

use bevy::prelude::*;
use crossbeam_channel::{Receiver, unbounded};
use notify::{RecursiveMode, Watcher};

use crate::session::Sessions;

#[derive(Resource)]
pub struct FileWatch {
	watcher:   Option<notify::RecommendedWatcher>,
	events:    Receiver<PathBuf>,
	watched:   HashSet<PathBuf>,
	pending:   Vec<(PathBuf, Instant)>,
	last_scan: Option<Instant>,
}

impl Default for FileWatch {
	fn default() -> Self {
		let (tx, events) = unbounded();
		let watcher = notify::recommended_watcher(move |result: notify::Result<notify::Event>| {
			if let Ok(event) = result
				&& (event.kind.is_modify() || event.kind.is_create())
			{
				for path in event.paths {
					let _ = tx.send(path);
				}
			}
		})
		.ok();
		Self { watcher, events, watched: HashSet::new(), pending: Vec::new(), last_scan: None }
	}
}

const DEBOUNCE: Duration = Duration::from_millis(150);

pub fn watch_artifacts(mut watch: ResMut<FileWatch>, mut sessions: ResMut<Sessions>) {
	let now = Instant::now();
	if watch
		.last_scan
		.is_none_or(|t| now - t > Duration::from_millis(500))
	{
		watch.last_scan = Some(now);
		let wanted: HashSet<PathBuf> = sessions
			.map
			.values()
			.flat_map(|s| s.artifacts.watched_paths())
			.collect();
		let added: Vec<PathBuf> = wanted.difference(&watch.watched).cloned().collect();
		for path in added {
			if let Some(watcher) = watch.watcher.as_mut()
				&& watcher.watch(&path, RecursiveMode::NonRecursive).is_ok()
			{
				watch.watched.insert(path);
			}
		}
	}
	while let Ok(path) = watch.events.try_recv() {
		if !watch.pending.iter().any(|(p, _)| p == &path) {
			watch.pending.push((path, now + DEBOUNCE));
		}
	}
	let (due, rest): (Vec<_>, Vec<_>) = watch.pending.drain(..).partition(|(_, at)| *at <= now);
	watch.pending = rest;
	for (path, _) in due {
		for session in sessions.map.values_mut() {
			session.artifacts.on_file_changed(&path);
		}
	}
}
