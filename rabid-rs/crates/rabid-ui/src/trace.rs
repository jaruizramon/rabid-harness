//! `RABID_RS_TRACE=1`: once a second, log frame times and how often each UI
//! region was rebuilt, to find render churn.

use std::{
	sync::{
		LazyLock,
		atomic::{AtomicU64, Ordering},
	},
	time::{Duration, Instant},
};

use bevy::prelude::*;

pub static ENABLED: LazyLock<bool> = LazyLock::new(|| std::env::var_os("RABID_RS_TRACE").is_some());

pub static LAYOUT: AtomicU64 = AtomicU64::new(0);
pub static PARTS: AtomicU64 = AtomicU64::new(0);
pub static TRANSCRIPT: AtomicU64 = AtomicU64::new(0);
pub static LIVE: AtomicU64 = AtomicU64::new(0);
pub static NODES: AtomicU64 = AtomicU64::new(0);

pub fn count(counter: &AtomicU64) {
	if *ENABLED {
		counter.fetch_add(1, Ordering::Relaxed);
	}
}

#[derive(Default)]
pub struct Window {
	started: Option<Instant>,
	frames:  u32,
	worst:   Duration,
	last:    Option<Instant>,
}

pub fn report(mut w: Local<Window>, nodes: Query<(), With<Node>>) {
	if !*ENABLED {
		return;
	}
	let now = Instant::now();
	if let Some(last) = w.last {
		w.worst = w.worst.max(now - last);
	}
	w.last = Some(now);
	w.frames += 1;
	let started = *w.started.get_or_insert(now);
	if now - started >= Duration::from_secs(1) {
		let take = |c: &AtomicU64| c.swap(0, Ordering::Relaxed);
		info!(
			"trace: {} fps, worst frame {} ms, rebuilds layout={} parts={} transcript={} live={}, ui \
			 nodes {}",
			w.frames,
			w.worst.as_millis(),
			take(&LAYOUT),
			take(&PARTS),
			take(&TRANSCRIPT),
			take(&LIVE),
			nodes.iter().count(),
		);
		let _ = take(&NODES);
		*w = Window { last: Some(now), ..default() };
	}
}
