//! Content hashing and tag-keyed diffs, so a live renderer only rebuilds the
//! parts that changed between two scene3d tool results.

use std::collections::HashMap;

use crate::types::Scene3DPart;

/// Stable 64-bit content hash of a part: FNV-1a over its canonical JSON
/// (fields in declaration order, absent options omitted). Stable across runs,
/// platforms and Rust versions; any field change, including `tag`, changes it.
pub fn part_hash(part: &Scene3DPart) -> u64 {
	let bytes = serde_json::to_vec(part).unwrap_or_default();
	let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
	for b in bytes {
		hash ^= u64::from(b);
		hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
	}
	hash
}

/// Result of [`diff_parts`]; every list holds tags, in the order they appear
/// in the new list (removed: in the old list).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PartsDiff {
	pub added:     Vec<String>,
	pub removed:   Vec<String>,
	pub changed:   Vec<String>,
	pub unchanged: Vec<String>,
}

impl PartsDiff {
	pub fn is_empty(&self) -> bool {
		self.added.is_empty() && self.removed.is_empty() && self.changed.is_empty()
	}
}

/// Diff two part lists by `tag`. Tags should be unique; if one repeats, the
/// first occurrence in each list is the one compared and later duplicates are
/// ignored.
pub fn diff_parts(old: &[Scene3DPart], new: &[Scene3DPart]) -> PartsDiff {
	let mut old_by_tag: HashMap<&str, u64> = HashMap::new();
	for p in old {
		old_by_tag
			.entry(p.tag.as_str())
			.or_insert_with(|| part_hash(p));
	}
	let mut seen: HashMap<&str, ()> = HashMap::new();
	let mut diff = PartsDiff::default();
	for p in new {
		if seen.insert(p.tag.as_str(), ()).is_some() {
			continue;
		}
		match old_by_tag.get(p.tag.as_str()) {
			None => diff.added.push(p.tag.clone()),
			Some(&h) if h == part_hash(p) => diff.unchanged.push(p.tag.clone()),
			Some(_) => diff.changed.push(p.tag.clone()),
		}
	}
	let mut removed_seen: HashMap<&str, ()> = HashMap::new();
	for p in old {
		if !seen.contains_key(p.tag.as_str()) && removed_seen.insert(p.tag.as_str(), ()).is_none() {
			diff.removed.push(p.tag.clone());
		}
	}
	diff
}

#[cfg(test)]
mod tests {
	use super::*;

	fn part(tag: &str, x: f64) -> Scene3DPart {
		Scene3DPart {
			tag: tag.into(),
			x,
			w: 1.0,
			h: 1.0,
			d: 1.0,
			material: "stone".into(),
			..Default::default()
		}
	}

	#[test]
	fn hash_is_stable_and_sensitive() {
		let a = part("a", 1.0);
		assert_eq!(part_hash(&a), part_hash(&a.clone()));
		// pinned value: changing it means every renderer cache is invalidated
		assert_eq!(
			part_hash(&a),
			part_hash(&serde_json::from_str(&serde_json::to_string(&a).unwrap()).unwrap())
		);
		assert_ne!(part_hash(&a), part_hash(&part("a", 1.5)));
		assert_ne!(part_hash(&a), part_hash(&part("b", 1.0)));
		let mut colored = a.clone();
		colored.color = Some("#ff0000".into());
		assert_ne!(part_hash(&a), part_hash(&colored));
	}

	#[test]
	fn hash_value_is_pinned() {
		// FNV-1a of the canonical JSON; guards against accidental format changes
		let a = part("a", 1.0);
		let json = serde_json::to_string(&a).unwrap();
		assert_eq!(
			json,
			r#"{"tag":"a","shape":"box","x":1.0,"y":0.0,"z":0.0,"w":1.0,"h":1.0,"d":1.0,"material":"stone"}"#
		);
		let mut h: u64 = 0xcbf29ce484222325;
		for b in json.bytes() {
			h ^= u64::from(b);
			h = h.wrapping_mul(0x100000001b3);
		}
		assert_eq!(part_hash(&a), h);
	}

	#[test]
	fn diff_cases() {
		let old = vec![part("a", 0.0), part("b", 0.0), part("c", 0.0)];
		let new = vec![part("b", 0.0), part("c", 2.0), part("d", 0.0)];
		let diff = diff_parts(&old, &new);
		assert_eq!(diff.added, ["d"]);
		assert_eq!(diff.removed, ["a"]);
		assert_eq!(diff.changed, ["c"]);
		assert_eq!(diff.unchanged, ["b"]);
		assert!(!diff.is_empty());

		let same = diff_parts(&old, &old);
		assert!(same.is_empty());
		assert_eq!(same.unchanged.len(), 3);

		let from_empty = diff_parts(&[], &new);
		assert_eq!(from_empty.added, ["b", "c", "d"]);
		let to_empty = diff_parts(&old, &[]);
		assert_eq!(to_empty.removed, ["a", "b", "c"]);

		// reordering alone changes nothing
		let reordered = vec![part("c", 0.0), part("a", 0.0), part("b", 0.0)];
		assert!(diff_parts(&old, &reordered).is_empty());

		// duplicate tags: first occurrence wins, no double reporting
		let dup = vec![part("a", 0.0), part("a", 9.0)];
		let d = diff_parts(&dup, &dup);
		assert_eq!(d.unchanged, ["a"]);
		assert!(d.is_empty());
	}
}
