//! Composer attachments: the + button (system file chooser), files dropped on
//! the window, and images pasted with Ctrl+V. Images go out as the prompt's
//! `images` (`ImageContent`): kept as they are when small enough, otherwise
//! scaled down and re-encoded as JPEG. Other files go out as `@"path"`
//! mentions, which the harness reads into the turn itself.
//!
//! Reading, decoding and encoding run on a worker thread; finished
//! attachments (with a thumbnail) land in the session's draft.

use std::{
	io::Cursor,
	path::{Path, PathBuf},
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
};

use base64::Engine;
use bevy::{
	asset::RenderAssetUsages,
	image::Image as BevyImage,
	prelude::*,
	render::render_resource::{Extent3d, TextureDimension, TextureFormat},
	window::FileDragAndDrop,
};
use crossbeam_channel::{Receiver, Sender};
use image::{DynamicImage, ImageFormat, imageops::FilterType};
use serde_json::{Value, json};

use crate::{
	layout::Layout,
	session::{SessionId, Sessions, ToastLevel},
};

/// Images at most this big go out untouched (providers cap one image at 5 MB).
const PASSTHROUGH_BYTES: usize = 3_500_000;
/// Re-encoded images: longest side, and the size to fit under.
const MAX_SIDE: u32 = 2048;
const TARGET_BYTES: usize = 1_500_000;
const THUMB: u32 = 96;

#[derive(Clone, Debug)]
pub enum AttachKind {
	/// Base64 data and its MIME type.
	Image { mime: String, data: String },
	/// Sent as an `@"path"` mention.
	File { path: PathBuf },
}

#[derive(Clone, Debug)]
pub struct Attachment {
	pub name:  String,
	pub kind:  AttachKind,
	/// Bytes sent (images) or on disk (files).
	pub bytes: u64,
	pub thumb: Option<Handle<BevyImage>>,
}

/// What the worker produces: an attachment, its RGBA thumbnail.
struct Prepared {
	name:  String,
	kind:  AttachKind,
	bytes: u64,
	thumb: Option<(u32, u32, Vec<u8>)>,
}

type Outcome = (SessionId, Result<Prepared, String>);

#[derive(Resource)]
pub struct Attach {
	tx:          Sender<Outcome>,
	rx:          Receiver<Outcome>,
	/// A file chooser is open (one at a time).
	choosing:    Arc<AtomicBool>,
	/// Attachments still being prepared, per session (the strip shows them).
	pub pending: std::collections::HashMap<SessionId, usize>,
}

impl Default for Attach {
	fn default() -> Self {
		let (tx, rx) = crossbeam_channel::unbounded();
		Self { tx, rx, choosing: Arc::new(AtomicBool::new(false)), pending: Default::default() }
	}
}

impl Attach {
	/// Prepare files for `session` in the background.
	pub fn add_paths(&mut self, session: SessionId, paths: Vec<PathBuf>) {
		if paths.is_empty() {
			return;
		}
		*self.pending.entry(session).or_default() += paths.len();
		let tx = self.tx.clone();
		std::thread::spawn(move || {
			for path in paths {
				let _ = tx.send((session, prepare_path(&path)));
			}
		});
	}

	/// The + button: pick files in the system file chooser.
	pub fn choose(&mut self, session: SessionId) {
		if self.choosing.swap(true, Ordering::SeqCst) {
			return;
		}
		*self.pending.entry(session).or_default() += 1;
		let tx = self.tx.clone();
		let choosing = self.choosing.clone();
		std::thread::spawn(move || {
			let picked = rfd::FileDialog::new()
				.set_title("Attach files")
				.pick_files()
				.unwrap_or_default();
			choosing.store(false, Ordering::SeqCst);
			// The chooser's own slot ends; each file is one result.
			let _ = tx.send((session, Err(String::new())));
			for path in picked {
				let _ = tx.send((session, prepare_path(&path)));
			}
		});
	}

	/// Ctrl+V: attach the clipboard's image, if it holds one. Text pastes
	/// into the composer as usual.
	pub fn paste_image(&mut self, session: SessionId) {
		*self.pending.entry(session).or_default() += 1;
		let tx = self.tx.clone();
		std::thread::spawn(move || {
			let outcome = match arboard::Clipboard::new().and_then(|mut c| c.get_image()) {
				Ok(img) => image::RgbaImage::from_raw(
					img.width as u32,
					img.height as u32,
					img.bytes.into_owned(),
				)
				.ok_or_else(|| "clipboard image has an unexpected size".to_owned())
				.and_then(|rgba| encode(DynamicImage::ImageRgba8(rgba), "pasted image".into())),
				// No image on the clipboard: nothing to attach, no message.
				Err(_) => Err(String::new()),
			};
			let _ = tx.send((session, outcome));
		});
	}

	/// Add an outcome as if the worker had produced it (tests).
	#[cfg(test)]
	fn try_recv(&self) -> Option<Outcome> {
		self.rx.try_recv().ok()
	}
}

fn image_format(path: &Path) -> Option<ImageFormat> {
	let ext = path.extension()?.to_str()?.to_ascii_lowercase();
	match ext.as_str() {
		"png" => Some(ImageFormat::Png),
		"jpg" | "jpeg" => Some(ImageFormat::Jpeg),
		"gif" => Some(ImageFormat::Gif),
		"webp" => Some(ImageFormat::WebP),
		"bmp" => Some(ImageFormat::Bmp),
		_ => None,
	}
}

fn file_name(path: &Path) -> String {
	path
		.file_name()
		.map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned())
}

fn prepare_path(path: &Path) -> Result<Prepared, String> {
	let name = file_name(path);
	let meta = std::fs::metadata(path).map_err(|e| format!("{name}: {e}"))?;
	if let Some(format) = image_format(path).filter(|_| meta.is_file()) {
		let raw = std::fs::read(path).map_err(|e| format!("{name}: {e}"))?;
		let decoded = image::load_from_memory_with_format(&raw, format)
			.map_err(|e| format!("{name}: not a readable image ({e})"))?;
		let mime = format.to_mime_type();
		let passthrough = matches!(
			format,
			ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::Gif | ImageFormat::WebP
		) && raw.len() <= PASSTHROUGH_BYTES
			&& decoded.width().max(decoded.height()) <= 8000;
		if passthrough {
			return Ok(Prepared {
				name,
				thumb: Some(thumbnail(&decoded)),
				bytes: raw.len() as u64,
				kind: AttachKind::Image {
					mime: mime.into(),
					data: base64::engine::general_purpose::STANDARD.encode(&raw),
				},
			});
		}
		return encode(decoded, name);
	}
	let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
	Ok(Prepared { name, bytes: meta.len(), thumb: None, kind: AttachKind::File { path } })
}

/// Scale down and encode as JPEG (PNG when that is already small enough).
fn encode(image: DynamicImage, name: String) -> Result<Prepared, String> {
	let thumb = thumbnail(&image);
	let mut png = Vec::new();
	if image
		.write_to(&mut Cursor::new(&mut png), ImageFormat::Png)
		.is_ok()
		&& png.len() <= TARGET_BYTES
	{
		return Ok(Prepared {
			name,
			thumb: Some(thumb),
			bytes: png.len() as u64,
			kind: AttachKind::Image {
				mime: "image/png".into(),
				data: base64::engine::general_purpose::STANDARD.encode(&png),
			},
		});
	}
	let mut side = MAX_SIDE;
	loop {
		let scaled = if image.width().max(image.height()) > side {
			image.resize(side, side, FilterType::Triangle)
		} else {
			image.clone()
		};
		let rgb = DynamicImage::ImageRgb8(scaled.to_rgb8());
		for quality in [85u8, 70, 55, 40] {
			let mut jpeg = Vec::new();
			let encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut jpeg, quality);
			rgb.write_with_encoder(encoder)
				.map_err(|e| format!("{name}: {e}"))?;
			if jpeg.len() <= TARGET_BYTES {
				return Ok(Prepared {
					name,
					thumb: Some(thumb),
					bytes: jpeg.len() as u64,
					kind: AttachKind::Image {
						mime: "image/jpeg".into(),
						data: base64::engine::general_purpose::STANDARD.encode(&jpeg),
					},
				});
			}
		}
		if side <= 512 {
			return Err(format!("{name}: too large even after compression"));
		}
		side = side * 3 / 4;
	}
}

fn thumbnail(image: &DynamicImage) -> (u32, u32, Vec<u8>) {
	let thumb = image.thumbnail(THUMB, THUMB).to_rgba8();
	(thumb.width(), thumb.height(), thumb.into_raw())
}

/// The prompt's `message` and `images` for a draft and its attachments:
/// files become `@"path"` mentions after the text.
pub fn prompt_payload(text: &str, attachments: &[Attachment]) -> (String, Option<Value>) {
	let mut message = text.to_owned();
	let mentions: Vec<String> = attachments
		.iter()
		.filter_map(|a| match &a.kind {
			AttachKind::File { path } => Some(format!("@\"{}\"", path.display())),
			AttachKind::Image { .. } => None,
		})
		.collect();
	if !mentions.is_empty() {
		if !message.trim().is_empty() {
			message.push_str("\n\n");
		}
		message.push_str(&mentions.join(" "));
	}
	let images: Vec<Value> = attachments
		.iter()
		.filter_map(|a| match &a.kind {
			AttachKind::Image { mime, data } => {
				Some(json!({"type": "image", "mimeType": mime, "data": data}))
			},
			AttachKind::File { .. } => None,
		})
		.collect();
	(message, (!images.is_empty()).then(|| Value::Array(images)))
}

/// "12 KB", "1.4 MB".
pub fn fmt_bytes(bytes: u64) -> String {
	match bytes {
		0..1024 => format!("{bytes} B"),
		1024..1_048_576 => format!("{} KB", bytes / 1024),
		_ => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
	}
}

/// Move finished attachments into their session's draft.
pub fn apply_attachments(
	mut attach: ResMut<Attach>,
	mut sessions: ResMut<Sessions>,
	mut images: ResMut<Assets<BevyImage>>,
) {
	while let Ok((session, outcome)) = attach.rx.try_recv() {
		if let Some(n) = attach.pending.get_mut(&session) {
			*n = n.saturating_sub(1);
		}
		let Some(s) = sessions.get_mut(session) else {
			continue;
		};
		match outcome {
			Ok(prepared) => {
				let thumb = prepared.thumb.map(|(w, h, rgba)| {
					images.add(BevyImage::new(
						Extent3d {
							width:                 w,
							height:                h,
							depth_or_array_layers: 1,
						},
						TextureDimension::D2,
						rgba,
						TextureFormat::Rgba8UnormSrgb,
						RenderAssetUsages::RENDER_WORLD | RenderAssetUsages::MAIN_WORLD,
					))
				});
				s.attachments.push(Attachment {
					name: prepared.name,
					kind: prepared.kind,
					bytes: prepared.bytes,
					thumb,
				});
			},
			Err(message) if !message.is_empty() => s.flash(message, ToastLevel::Err),
			Err(_) => {},
		}
		s.gen_attach += 1;
	}
}

/// Files dropped on the window attach to the focused pane's conversation.
pub fn drop_files(
	mut drops: MessageReader<FileDragAndDrop>,
	mut attach: ResMut<Attach>,
	mut sessions: ResMut<Sessions>,
	layout: Res<Layout>,
) {
	let mut paths = Vec::new();
	for drop in drops.read() {
		if let FileDragAndDrop::DroppedFile { path_buf, .. } = drop {
			paths.push(path_buf.clone());
		}
	}
	if paths.is_empty() {
		return;
	}
	let Some(id) = layout.session_of(layout.focus) else {
		return;
	};
	if let Some(s) = sessions.get_mut(id) {
		s.gen_attach += 1;
	}
	attach.add_paths(id, paths);
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn builds_prompt_payload_and_prepares_files() {
		let dir = std::env::temp_dir().join(format!("rabid-attach-{}", std::process::id()));
		std::fs::create_dir_all(&dir).unwrap();
		// A 3000×2000 noisy PNG: too large to pass through, re-encoded as JPEG.
		let big = image::RgbImage::from_fn(3000, 2000, |x, y| {
			image::Rgb([(x * 7 % 251) as u8, (y * 13 % 241) as u8, ((x ^ y) % 256) as u8])
		});
		let big_path = dir.join("big.png");
		big.save(&big_path).unwrap();
		let small_path = dir.join("small.png");
		image::RgbImage::new(10, 10).save(&small_path).unwrap();
		let note = dir.join("notes.txt");
		std::fs::write(&note, "hello").unwrap();

		let small = prepare_path(&small_path).unwrap();
		assert!(matches!(&small.kind, AttachKind::Image { mime, .. } if mime == "image/png"));
		assert_eq!(small.bytes, std::fs::metadata(&small_path).unwrap().len());
		let big = prepare_path(&big_path).unwrap();
		match &big.kind {
			AttachKind::Image { mime, .. } => assert!(mime == "image/jpeg" || mime == "image/png"),
			other => panic!("{other:?}"),
		}
		assert!(big.bytes as usize <= TARGET_BYTES.max(PASSTHROUGH_BYTES));
		assert!(
			big.thumb
				.as_ref()
				.is_some_and(|(w, h, _)| *w <= THUMB && *h <= THUMB)
		);
		let file = prepare_path(&note).unwrap();
		assert!(matches!(&file.kind, AttachKind::File { .. }));
		assert!(prepare_path(&dir.join("missing.txt")).is_err());

		let attachments: Vec<Attachment> = [small, file]
			.into_iter()
			.map(|p| Attachment { name: p.name, kind: p.kind, bytes: p.bytes, thumb: None })
			.collect();
		let (message, images) = prompt_payload("look at these", &attachments);
		assert!(message.starts_with("look at these\n\n@\""), "{message}");
		assert!(message.ends_with("notes.txt\""));
		let images = images.unwrap();
		assert_eq!(images[0]["type"], "image");
		assert_eq!(images[0]["mimeType"], "image/png");
		let (only, none) = prompt_payload("", &attachments[1..]);
		assert!(only.starts_with("@\"") && none.is_none());
		assert_eq!(fmt_bytes(2048), "2 KB");
		let _ = Attach::default().try_recv();
		std::fs::remove_dir_all(&dir).ok();
	}
}
