//! Colour parsing.
//!
//! Every colour in this crate is **sRGB-encoded floats in 0..=1**, exactly the
//! `#rrggbb` the emitter writes. three.js r160 (colour management on) converts
//! those to linear internally, as does Bevy's `Color::srgb`, so a renderer
//! should feed these values to an sRGB constructor. [`srgb_to_linear`] is
//! provided for renderers that need linear values.

/// Parse `#rrggbb`, `#rgb`, `rrggbb`, `rgb` or `0xrrggbb` into sRGB floats.
///
/// Mirrors `normalizeColor` in scene3d.ts (~line 557), which is what the tool
/// accepts; anything else returns `None`.
pub fn parse_hex_color(value: &str) -> Option<[f32; 3]> {
	let raw = value.trim();
	let body = raw
		.strip_prefix("0x")
		.or_else(|| raw.strip_prefix("0X"))
		.or_else(|| raw.strip_prefix('#'))
		.unwrap_or(raw);
	if !body.bytes().all(|b| b.is_ascii_hexdigit()) {
		return None;
	}
	let full: String = match body.len() {
		3 => body.chars().flat_map(|c| [c, c]).collect(),
		6 => body.to_string(),
		_ => return None,
	};
	let channel = |i: usize| {
		u8::from_str_radix(&full[i..i + 2], 16)
			.ok()
			.map(|v| v as f32 / 255.0)
	};
	Some([channel(0)?, channel(2)?, channel(4)?])
}

/// Like [`parse_hex_color`], but an unparseable colour becomes white, which is
/// what three.js renders for a colour string it cannot read.
pub fn color_or_white(value: &str) -> [f32; 3] {
	parse_hex_color(value).unwrap_or([1.0, 1.0, 1.0])
}

/// `0xrrggbb` literal to sRGB floats.
pub(crate) fn hex(value: u32) -> [f32; 3] {
	[
		((value >> 16) & 0xff) as f32 / 255.0,
		((value >> 8) & 0xff) as f32 / 255.0,
		(value & 0xff) as f32 / 255.0,
	]
}

/// sRGB transfer function, the same curve three.js `SRGBToLinear` uses.
pub fn srgb_to_linear(c: [f32; 3]) -> [f32; 3] {
	c.map(|v| {
		if v < 0.04045 {
			v / 12.92
		} else {
			((v + 0.055) / 1.055).powf(2.4)
		}
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_hex_forms() {
		assert_eq!(parse_hex_color("#ffffff"), Some([1.0, 1.0, 1.0]));
		assert_eq!(parse_hex_color("#f00"), Some([1.0, 0.0, 0.0]));
		assert_eq!(parse_hex_color("0x000000"), Some([0.0, 0.0, 0.0]));
		assert_eq!(parse_hex_color("#c0705a"), Some(hex(0xc0705a)));
		assert_eq!(parse_hex_color("red"), None);
		assert_eq!(parse_hex_color("#12345"), None);
		assert_eq!(color_or_white("nope"), [1.0, 1.0, 1.0]);
	}

	#[test]
	fn linear_conversion_endpoints() {
		assert_eq!(srgb_to_linear([0.0, 1.0, 0.0]), [0.0, 1.0, 0.0]);
		let mid = srgb_to_linear([0.5, 0.5, 0.5])[0];
		assert!((mid - 0.214).abs() < 1e-3);
	}
}
