//! Frame cap for the window: at most 120 frames a second (vsync still
//! applies below that). `RABID_RS_MAX_FPS=<n>` changes it, `0` lifts it.
//! The update sleeps out the rest of its slot at the end of the frame.

use std::time::{Duration, Instant};

use bevy::prelude::*;

pub const DEFAULT_MAX_FPS: f64 = 120.0;

#[derive(Resource)]
pub struct FrameCap {
	period: Duration,
	next:   Instant,
}

pub fn max_fps() -> f64 {
	std::env::var("RABID_RS_MAX_FPS")
		.ok()
		.and_then(|v| v.trim().parse::<f64>().ok())
		.filter(|v| *v >= 0.0)
		.unwrap_or(DEFAULT_MAX_FPS)
}

pub fn plugin(app: &mut App) {
	let fps = max_fps();
	if fps <= 0.0 {
		return;
	}
	app.insert_resource(FrameCap {
		period: Duration::from_secs_f64(1.0 / fps),
		next:   Instant::now(),
	})
	.add_systems(Last, limit);
}

pub fn limit(mut cap: ResMut<FrameCap>) {
	let now = Instant::now();
	if now < cap.next {
		std::thread::sleep(cap.next - now);
	}
	// A late frame starts a new schedule rather than rushing to catch up.
	let period = cap.period;
	cap.next = cap.next.max(now) + period;
	if cap.next + period < Instant::now() {
		cap.next = Instant::now() + period;
	}
}
