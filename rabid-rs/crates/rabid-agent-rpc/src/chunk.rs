//! Protocol v2 `rpc_chunk` reassembly (`docs/rpc.md`, "Transport and Framing").

use base64::Engine as _;
use serde_json::Value;

#[derive(Default)]
pub struct Reassembler {
	current:   Option<Pending>,
	max_bytes: usize,
}

struct Pending {
	chunk_id:    String,
	count:       u64,
	next:        u64,
	byte_length: usize,
	bytes:       Vec<u8>,
}

impl Reassembler {
	pub fn new(max_bytes: usize) -> Self {
		Self { current: None, max_bytes }
	}

	/// Feed one `rpc_chunk` frame. Returns the logical frame once complete.
	pub fn push(&mut self, frame: &Value) -> Result<Option<Value>, String> {
		let chunk_id = frame
			.get("chunkId")
			.and_then(Value::as_str)
			.ok_or("rpc_chunk without chunkId")?;
		let index = frame
			.get("index")
			.and_then(Value::as_u64)
			.ok_or("rpc_chunk without index")?;
		let count = frame
			.get("count")
			.and_then(Value::as_u64)
			.ok_or("rpc_chunk without count")?;
		let byte_length = frame
			.get("byteLength")
			.and_then(Value::as_u64)
			.ok_or("rpc_chunk without byteLength")? as usize;
		let data = frame
			.get("data")
			.and_then(Value::as_str)
			.ok_or("rpc_chunk without data")?;
		if count == 0 || byte_length > self.max_bytes {
			return Err(format!("rpc_chunk {chunk_id}: bad count {count} or length {byte_length}"));
		}
		if index == 0 {
			if self.current.is_some() {
				return Err(format!("rpc_chunk {chunk_id} interrupts an unfinished sequence"));
			}
			self.current = Some(Pending {
				chunk_id: chunk_id.to_owned(),
				count,
				next: 0,
				byte_length,
				bytes: Vec::with_capacity(byte_length),
			});
		}
		let pending = self
			.current
			.as_mut()
			.ok_or_else(|| format!("rpc_chunk {chunk_id} index {index} without a start"))?;
		if pending.chunk_id != chunk_id
			|| pending.next != index
			|| pending.count != count
			|| pending.byte_length != byte_length
		{
			return Err(format!("rpc_chunk {chunk_id} index {index} out of sequence"));
		}
		let decoded = base64::engine::general_purpose::STANDARD
			.decode(data)
			.map_err(|e| format!("rpc_chunk {chunk_id}: {e}"))?;
		pending.bytes.extend_from_slice(&decoded);
		pending.next += 1;
		if pending.bytes.len() > pending.byte_length {
			return Err(format!("rpc_chunk {chunk_id} exceeds its byteLength"));
		}
		if pending.next < pending.count {
			return Ok(None);
		}
		let done = self.current.take().expect("pending checked above");
		if done.bytes.len() != done.byte_length {
			return Err(format!(
				"rpc_chunk {chunk_id}: {} bytes, expected {}",
				done.bytes.len(),
				done.byte_length
			));
		}
		let text = String::from_utf8(done.bytes).map_err(|e| format!("rpc_chunk {chunk_id}: {e}"))?;
		serde_json::from_str(&text)
			.map(Some)
			.map_err(|e| format!("rpc_chunk {chunk_id}: {e}"))
	}
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;

	fn chunks(value: &Value, parts: usize) -> Vec<Value> {
		let text = value.to_string();
		let bytes = text.as_bytes();
		let size = bytes.len().div_ceil(parts);
		bytes
			.chunks(size)
			.enumerate()
			.map(|(i, part)| {
				json!({"type": "rpc_chunk", "chunkId": "c1", "index": i, "count": bytes.len().div_ceil(size),
					"byteLength": bytes.len(), "data": base64::engine::general_purpose::STANDARD.encode(part)})
			})
			.collect()
	}

	#[test]
	fn reassembles_in_order() {
		let value = json!({"type": "message_end", "text": "x".repeat(1000)});
		let mut r = Reassembler::new(1 << 20);
		let parts = chunks(&value, 4);
		let mut out = None;
		for part in &parts {
			out = r.push(part).unwrap();
		}
		assert_eq!(out, Some(value));
	}

	#[test]
	fn rejects_out_of_order() {
		let value = json!({"a": "y".repeat(100)});
		let parts = chunks(&value, 3);
		let mut r = Reassembler::new(1 << 20);
		r.push(&parts[0]).unwrap();
		assert!(r.push(&parts[2]).is_err());
	}
}
