//! Dome revolution profiles (scene3d.ts `DOME_PROFILES`, ~579-638) and the
//! lathe profile the emitter builds from them (~4409-4418).

use crate::types::DomeProfile;

/// Normalised (radius 0..~1.1, height 0..1) points, base first, apex last.
pub fn dome_profile_points(profile: DomeProfile) -> &'static [[f64; 2]] {
	match profile {
		DomeProfile::Hemisphere => &[
			[1.0, 0.0],
			[0.98, 0.12],
			[0.92, 0.3],
			[0.8, 0.5],
			[0.62, 0.68],
			[0.42, 0.82],
			[0.22, 0.93],
			[0.08, 0.98],
			[0.0, 1.0],
		],
		DomeProfile::Onion | DomeProfile::Other => &[
			[0.6, 0.0],
			[0.85, 0.06],
			[1.02, 0.16],
			[1.12, 0.3],
			[1.08, 0.44],
			[0.92, 0.58],
			[0.66, 0.72],
			[0.4, 0.84],
			[0.18, 0.93],
			[0.05, 0.98],
			[0.0, 1.0],
		],
		DomeProfile::Bell => &[
			[0.86, 0.0],
			[0.98, 0.1],
			[1.0, 0.22],
			[0.97, 0.36],
			[0.88, 0.52],
			[0.72, 0.68],
			[0.5, 0.82],
			[0.28, 0.92],
			[0.1, 0.98],
			[0.0, 1.0],
		],
		DomeProfile::Ogee => &[
			[0.8, 0.0],
			[0.95, 0.1],
			[1.0, 0.22],
			[0.94, 0.36],
			[1.01, 0.5],
			[0.95, 0.62],
			[0.7, 0.76],
			[0.4, 0.88],
			[0.14, 0.96],
			[0.0, 1.0],
		],
		DomeProfile::Pointed => &[
			[1.0, 0.0],
			[0.92, 0.15],
			[0.78, 0.35],
			[0.6, 0.55],
			[0.42, 0.72],
			[0.26, 0.86],
			[0.12, 0.95],
			[0.0, 1.0],
		],
	}
}

/// The lathe profile for a dome `w` wide and `h` tall: `[0,0]` (so the dome
/// has a floor) followed by the profile scaled so its widest point is `w/2`.
pub fn dome_lathe_points(profile: DomeProfile, w: f64, h: f64) -> Vec<[f64; 2]> {
	let points = dome_profile_points(profile);
	let widest = points
		.iter()
		.map(|p| p[0])
		.fold(f64::NEG_INFINITY, f64::max);
	std::iter::once([0.0, 0.0])
		.chain(
			points
				.iter()
				.map(|&[r, y]| [(r / widest) * (w / 2.0), y * h]),
		)
		.collect()
}
