//! The TUI status line's git segment: branch plus `*unstaged +staged
//! ?untracked` counts for each session's directory. `git status --porcelain=v2
//! --branch` runs off the main thread every few seconds per directory; sessions
//! outside a repository show nothing.

use std::{
	collections::{HashMap, HashSet},
	path::{Path, PathBuf},
	process::Command,
	time::Duration,
};

use bevy::prelude::*;

use crate::session::Sessions;

/// How often a directory's status is re-read.
const EVERY: Duration = Duration::from_secs(3);

#[derive(Clone, Debug, Default, PartialEq, Eq, Hash)]
pub struct GitStatus {
	pub branch:    String,
	pub staged:    usize,
	pub unstaged:  usize,
	pub untracked: usize,
}

impl GitStatus {
	pub fn dirty(&self) -> bool {
		self.staged + self.unstaged + self.untracked > 0
	}

	/// `*3 +1 ?2`, as the TUI writes the counts (empty when clean).
	pub fn counts(&self) -> String {
		let mut parts = Vec::new();
		if self.unstaged > 0 {
			parts.push(format!("*{}", self.unstaged));
		}
		if self.staged > 0 {
			parts.push(format!("+{}", self.staged));
		}
		if self.untracked > 0 {
			parts.push(format!("?{}", self.untracked));
		}
		parts.join(" ")
	}
}

/// Parse `git status --porcelain=v2 --branch`.
pub fn parse(out: &str) -> GitStatus {
	let mut status = GitStatus::default();
	let mut oid = String::new();
	for line in out.lines() {
		if let Some(head) = line.strip_prefix("# branch.head ") {
			status.branch = head.to_owned();
		} else if let Some(o) = line.strip_prefix("# branch.oid ") {
			oid = o.chars().take(7).collect();
		} else if let Some(rest) = line.strip_prefix("1 ").or_else(|| line.strip_prefix("2 ")) {
			let xy: Vec<char> = rest.chars().take(2).collect();
			if xy.first().is_some_and(|c| *c != '.') {
				status.staged += 1;
			}
			if xy.get(1).is_some_and(|c| *c != '.') {
				status.unstaged += 1;
			}
		} else if line.starts_with("u ") {
			status.unstaged += 1;
		} else if line.starts_with("? ") {
			status.untracked += 1;
		}
	}
	if status.branch == "(detached)" && !oid.is_empty() {
		status.branch = oid;
	}
	status
}

fn read(cwd: &Path) -> Option<GitStatus> {
	let out = Command::new("git")
		.args(["--no-optional-locks", "status", "--porcelain=v2", "--branch"])
		.current_dir(cwd)
		.env("GIT_TERMINAL_PROMPT", "0")
		.output()
		.ok()?;
	out.status
		.success()
		.then(|| parse(&String::from_utf8_lossy(&out.stdout)))
}

#[derive(Resource)]
pub struct VcsPoll {
	tx:        crossbeam_channel::Sender<(PathBuf, Option<GitStatus>)>,
	rx:        crossbeam_channel::Receiver<(PathBuf, Option<GitStatus>)>,
	due:       HashMap<PathBuf, Duration>,
	in_flight: HashSet<PathBuf>,
}

impl Default for VcsPoll {
	fn default() -> Self {
		let (tx, rx) = crossbeam_channel::unbounded();
		Self { tx, rx, due: HashMap::new(), in_flight: HashSet::new() }
	}
}

/// Start due reads and hand finished ones to their sessions.
pub fn poll_vcs(mut poll: ResMut<VcsPoll>, mut sessions: ResMut<Sessions>, time: Res<Time<Real>>) {
	let now = time.elapsed();
	let results: Vec<_> = poll.rx.try_iter().collect();
	for (cwd, status) in results {
		poll.in_flight.remove(&cwd);
		for session in sessions.map.values_mut().filter(|s| s.cwd == cwd) {
			if session.git != status {
				session.git = status.clone();
			}
		}
	}
	let dirs: HashSet<PathBuf> = sessions.map.values().map(|s| s.cwd.clone()).collect();
	poll.due.retain(|d, _| dirs.contains(d));
	for cwd in dirs {
		if poll.in_flight.contains(&cwd) || poll.due.get(&cwd).is_some_and(|due| *due > now) {
			continue;
		}
		poll.due.insert(cwd.clone(), now + EVERY);
		poll.in_flight.insert(cwd.clone());
		let tx = poll.tx.clone();
		std::thread::spawn(move || {
			let status = read(&cwd);
			let _ = tx.send((cwd, status));
		});
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_porcelain_v2() {
		let out = "# branch.oid 0123456789abcdef\n# branch.head main\n1 .M N... 100644 100644 \
		           100644 a b src/a.rs\n1 M. N... 100644 100644 100644 a b src/b.rs\n1 MM N... \
		           100644 100644 100644 a b src/c.rs\n? new.txt\n? other/\n";
		let s = parse(out);
		assert_eq!(s, GitStatus {
			branch:    "main".into(),
			staged:    2,
			unstaged:  2,
			untracked: 2,
		});
		assert_eq!(s.counts(), "*2 +2 ?2");
		let detached = parse("# branch.oid abcdef0123\n# branch.head (detached)\n");
		assert_eq!(detached.branch, "abcdef0");
		assert!(!detached.dirty());
	}
}
