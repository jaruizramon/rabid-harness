//! `RABID_RS_FPS=1`: log frame timing every two seconds — the CPU time of
//! one update (First → Last), its worst case, how many updates went past a
//! 60 Hz budget, and the presented frame rate (capped by `frame_cap`).

use std::{
	sync::LazyLock,
	time::{Duration, Instant},
};

use bevy::prelude::*;

pub static ENABLED: LazyLock<bool> = LazyLock::new(|| std::env::var_os("RABID_RS_FPS").is_some());

const WINDOW: Duration = Duration::from_secs(2);

#[derive(Resource)]
pub struct FrameStats {
	start:   Instant,
	ui_from: Instant,
	ui_ms:   Vec<f32>,
	since:   Instant,
	work_ms: Vec<f32>,
}

impl Default for FrameStats {
	fn default() -> Self {
		Self {
			start:   Instant::now(),
			ui_from: Instant::now(),
			ui_ms:   Vec::new(),
			since:   Instant::now(),
			work_ms: Vec::new(),
		}
	}
}

pub fn plugin(app: &mut App) {
	if !*ENABLED {
		return;
	}
	app.init_resource::<FrameStats>()
		.add_systems(First, |mut stats: ResMut<FrameStats>| stats.start = Instant::now())
		.add_systems(
			PostUpdate,
			(|mut stats: ResMut<FrameStats>| stats.ui_from = Instant::now())
				.before(bevy::ui::UiSystems::Prepare),
		)
		.add_systems(
			PostUpdate,
			(|mut stats: ResMut<FrameStats>| {
				let ms = stats.ui_from.elapsed().as_secs_f32() * 1000.0;
				stats.ui_ms.push(ms);
			})
			.after(bevy::ui::UiSystems::PostLayout),
		)
		.add_systems(Last, report.before(crate::frame_cap::limit));
}

fn report(mut stats: ResMut<FrameStats>) {
	let work = stats.start.elapsed().as_secs_f32() * 1000.0;
	stats.work_ms.push(work);
	let span = stats.since.elapsed();
	if span < WINDOW {
		return;
	}
	let n = stats.work_ms.len().max(1);
	let avg = stats.work_ms.iter().sum::<f32>() / n as f32;
	let worst = stats.work_ms.iter().cloned().fold(0.0, f32::max);
	let over = stats.work_ms.iter().filter(|ms| **ms > 16.7).count();
	let ui = stats.ui_ms.iter().sum::<f32>() / stats.ui_ms.len().max(1) as f32;
	stats.ui_ms.clear();
	info!(
		"fps: {:.0} frames/s · update avg {avg:.1} ms (ui layout+text {ui:.1}) · worst {worst:.1} \
		 ms · {over}/{n} over 16.7 ms",
		n as f64 / span.as_secs_f64()
	);
	stats.work_ms.clear();
	stats.since = Instant::now();
}
