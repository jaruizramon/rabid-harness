//! JavaScript number semantics the emitter relies on.
//!
//! The TS emitter writes geometry parameters into the page with
//! `Number.prototype.toFixed`, so the browser builds the mesh from the rounded
//! value. Porting the rounding keeps our meshes identical to the page's.

/// `x.toFixed(digits)` parsed back to a number, as the page sees it.
///
/// Rounds the exact binary value of `x` to the nearest decimal, picking the
/// larger magnitude on an exact tie (ECMA-262 `toFixed`).
pub(crate) fn to_fixed(x: f64, digits: usize) -> f64 {
	if !x.is_finite() || x.abs() >= 1e21 {
		return x;
	}
	const EXTRA: usize = 25;
	let mag = x.abs();
	let rounded = format!("{mag:.digits$}");
	let long = format!("{mag:.prec$}", prec = digits + EXTRA);
	let tail = &long[long.len() - EXTRA..];
	let tie = tail.starts_with('5') && tail[1..].bytes().all(|b| b == b'0');
	let value = if tie {
		// Rust formats exact ties to even; JS takes the larger candidate.
		let truncated: f64 = long[..long.len() - EXTRA].parse().unwrap_or(mag);
		let up = truncated + 10f64.powi(-(digits as i32));
		format!("{up:.digits$}").parse().unwrap_or(up)
	} else {
		rounded.parse().unwrap_or(mag)
	};
	if x < 0.0 { -value } else { value }
}

/// `toFixed(3)`.
pub(crate) fn fx3(x: f64) -> f64 {
	to_fixed(x, 3)
}

/// `toFixed(4)`.
pub(crate) fn fx4(x: f64) -> f64 {
	to_fixed(x, 4)
}

/// `Math.round`: halves round toward +infinity.
pub(crate) fn js_round(x: f64) -> f64 {
	(x + 0.5).floor()
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn to_fixed_matches_js() {
		assert_eq!(fx3(1.23456), 1.235);
		assert_eq!(fx3(-1.23456), -1.235);
		// exact binary tie: JS gives 0.063, round-half-even would give 0.062
		assert_eq!(fx3(0.0625), 0.063);
		// 1.0005 is really 1.000499999…, so JS gives 1.000
		assert_eq!(fx3(1.0005), 1.0);
		// the page writes rotations with 4 decimals
		let quarter: f64 = "1.5708".parse().unwrap();
		assert_eq!(fx4(std::f64::consts::FRAC_PI_2), quarter);
		assert_eq!(fx3(0.0), 0.0);
	}

	#[test]
	fn js_round_halves_up() {
		assert_eq!(js_round(2.5), 3.0);
		assert_eq!(js_round(-2.5), -2.0);
		assert_eq!(js_round(2.4), 2.0);
	}
}
