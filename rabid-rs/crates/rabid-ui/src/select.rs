//! Selecting text in a conversation, as in the web view: press and drag
//! across any of the transcript's text (paragraphs, bubbles, tables, tool
//! output), double-click for a word, triple-click for a block; Ctrl+C copies.
//!
//! The transcript is many `Text` nodes, so a selection runs from an anchor
//! (node, byte offset) to a focus in document order. Hit-testing and the
//! highlight shapes come from each node's parley layout (the one Bevy drew
//! it with); the highlights are an overlay clipped like the text they cover.

use std::collections::HashMap;

use bevy::{
	clipboard::Clipboard,
	picking::pointer::{PointerAction, PointerButton, PointerId, PointerInput},
	prelude::*,
	text::ComputedTextBlock,
	ui::CalculatedClip,
	window::{CursorIcon, PrimaryWindow, SystemCursorIcon},
};
use parley::{Affinity, Cursor, Selection};

use crate::{
	chat::TranscriptView, markdown::LinkSpan, scroll::AutoScroll, session::ToastLevel,
	sheet::SheetLayer, theme::Theme, toast::Toasts,
};

/// Presses closer together than this (and this close) count as a double or
/// triple click.
const MULTI_CLICK_SECS: f64 = 0.45;
const MULTI_CLICK_PX: f32 = 5.0;
/// Dragging past the transcript's top or bottom scrolls it, this many logical
/// px per second for each px beyond the edge.
const EDGE_SCROLL: f32 = 12.0;

#[derive(Resource, Default)]
pub struct TextSelect {
	/// The transcript the selection is in.
	view:       Option<Entity>,
	anchor:     Option<(Entity, usize)>,
	focus:      Option<(Entity, usize)>,
	dragging:   bool,
	/// Mouse pointer, logical px.
	pointer:    Vec2,
	last_press: Option<(f64, Vec2, u8)>,
	layer:      Option<Entity>,
	highlights: Vec<Entity>,
	/// The selected text, as copied (kept for tests and Ctrl+C).
	pub text:   String,
}

impl TextSelect {
	fn clear(&mut self) {
		self.view = None;
		self.anchor = None;
		self.focus = None;
		self.dragging = false;
		self.text.clear();
	}
}

type TextItem<'a> = (
	&'a ComputedTextBlock,
	&'a ComputedNode,
	&'a UiGlobalTransform,
	&'a InheritedVisibility,
	Option<&'a CalculatedClip>,
	Option<&'a TextLayout>,
);

/// The node's text laid out as it is drawn. The layout Bevy keeps is also
/// used to measure the node at other widths (min/max content), so its line
/// breaks are not always the drawn ones: break a copy at the node's content
/// width with its alignment, as Bevy does for the final layout.
fn drawn_layout<B: parley::Brush>(
	layout: &parley::Layout<B>,
	item: &TextItem,
) -> parley::Layout<B> {
	let (_, node, .., text_layout) = item;
	let mut drawn = layout.clone();
	drawn.break_all_lines(Some(node.content_box().width().max(1.0)));
	let justify = text_layout.map_or(Justify::default(), |t| t.justify);
	drawn.align(justify.into(), parley::AlignmentOptions::default());
	drawn
}

/// The transcript's text nodes in document order (spans belong to their
/// `Text`).
fn texts_in(
	root: Entity,
	children: &Query<&Children>,
	texts: &Query<TextItem, With<Text>>,
	out: &mut Vec<Entity>,
) {
	if texts.contains(root) {
		out.push(root);
		return;
	}
	if let Ok(kids) = children.get(root) {
		for kid in kids {
			texts_in(*kid, children, texts, out);
		}
	}
}

/// A node's border box in physical px.
fn rect_of(node: &ComputedNode, transform: &UiGlobalTransform) -> Rect {
	Rect::from_center_size(transform.translation, node.size())
}

/// Where `point` (physical px) falls in a node's text, as a byte offset;
/// points outside the node are clamped into it.
fn offset_at(point: Vec2, item: &TextItem) -> usize {
	let (block, node, transform, ..) = item;
	let origin = transform.translation + node.content_box().min;
	let content = node.content_box();
	let local = (point - origin).clamp(Vec2::ZERO, content.size().max(Vec2::ZERO));
	Cursor::from_point(&drawn_layout(block.buffer(), item), local.x, local.y).index()
}

/// The full text of a node, as its layout indexes it.
fn node_text(
	item_entity: Entity,
	block: &ComputedTextBlock,
	strings: &Query<AnyOf<(&Text, &TextSpan)>>,
) -> String {
	let _ = item_entity;
	let mut out = String::new();
	for part in block.entities() {
		if let Ok((text, span)) = strings.get(part.entity) {
			if let Some(text) = text {
				out.push_str(&text.0);
			} else if let Some(span) = span {
				out.push_str(&span.0);
			}
		}
	}
	out
}

#[allow(clippy::too_many_arguments)]
pub fn select_text(
	mut commands: Commands,
	mut input: MessageReader<PointerInput>,
	mut select: ResMut<TextSelect>,
	time: Res<Time>,
	keys: Res<ButtonInput<KeyCode>>,
	theme: Res<Theme>,
	mut clipboard: ResMut<Clipboard>,
	mut toasts: ResMut<Toasts>,
	children: Query<&Children>,
	texts: Query<TextItem, With<Text>>,
	strings: Query<AnyOf<(&Text, &TextSpan)>>,
	mut views: Query<
		(Entity, &ComputedNode, &UiGlobalTransform, &InheritedVisibility, &mut ScrollPosition),
		With<TranscriptView>,
	>,
	sheets: Query<(), With<SheetLayer>>,
	mut nodes: Query<(&mut Node, &mut Visibility), Without<TranscriptView>>,
	mut link: LinkParams,
) {
	let ctrl = keys.any_pressed([KeyCode::ControlLeft, KeyCode::ControlRight]);
	let scale = views
		.iter()
		.next()
		.map_or(1.0, |(_, node, ..)| node.inverse_scale_factor())
		.max(f32::EPSILON);
	let physical = |logical: Vec2| logical / scale;

	// A selection whose text was rebuilt away (a redraw, a closed pane) ends.
	let alive = |at: Option<(Entity, usize)>| at.is_none_or(|(e, _)| texts.contains(e));
	if !alive(select.anchor)
		|| !alive(select.focus)
		|| select.view.is_some_and(|v| !views.contains(v))
	{
		select.clear();
	}

	for event in input.read() {
		if event.pointer_id != PointerId::Mouse {
			continue;
		}
		let at = event.location.position;
		match event.action {
			PointerAction::Move { .. } => select.pointer = at,
			PointerAction::Press(PointerButton::Primary) => {
				select.pointer = at;
				select.clear();
				// A sheet (dialog, picker) above the transcript takes the press.
				if !sheets.is_empty() {
					select.last_press = None;
					continue;
				}
				let point = physical(at);
				let Some((view, ..)) = views.iter().find(|(_, node, transform, vis, _)| {
					vis.get() && rect_of(node, transform).contains(point)
				}) else {
					select.last_press = None;
					continue;
				};
				// Ctrl+click on a link opens it (and selects nothing).
				if ctrl
					&& let Some(url) = link_under(point, view, &children, &texts, &strings, &link.spans)
				{
					toasts.push(format!("Opening {url}"), ToastLevel::Info);
					link.links.open(&url);
					select.last_press = None;
					continue;
				}
				let now = time.elapsed_secs_f64();
				let clicks = match select.last_press {
					Some((t, p, n)) if now - t < MULTI_CLICK_SECS && p.distance(at) < MULTI_CLICK_PX => {
						n % 3 + 1
					},
					_ => 1,
				};
				select.last_press = Some((now, at, clicks));
				let mut order = Vec::new();
				texts_in(view, &children, &texts, &mut order);
				let hit = order.iter().copied().find(|e| {
					texts
						.get(*e)
						.is_ok_and(|item| item.3.get() && rect_of(item.1, item.2).contains(point))
				});
				select.view = Some(view);
				match (hit, clicks) {
					(Some(entity), 2) => {
						let item = texts.get(entity).unwrap();
						let origin = item.2.translation + item.1.content_box().min;
						let local = point - origin;
						let range = Selection::word_from_point(
							&drawn_layout(item.0.buffer(), &item),
							local.x,
							local.y,
						)
						.text_range();
						select.anchor = Some((entity, range.start));
						select.focus = Some((entity, range.end));
					},
					(Some(entity), 3) => {
						let len = node_text(entity, texts.get(entity).unwrap().0, &strings).len();
						select.anchor = Some((entity, 0));
						select.focus = Some((entity, len));
					},
					_ => {
						// Pressing beside the text (a margin) starts from the
						// nearest node, as a drag from there would.
						let Some(entity) = hit.or_else(|| nearest(point, &order, &texts)) else {
							continue;
						};
						let offset = offset_at(point, &texts.get(entity).unwrap());
						select.anchor = Some((entity, offset));
						select.focus = Some((entity, offset));
						select.dragging = true;
					},
				}
			},
			PointerAction::Release(PointerButton::Primary) => {
				select.pointer = at;
				select.dragging = false;
			},
			_ => {},
		}
	}

	// Dragging: the focus follows the pointer; past the transcript's edge the
	// transcript scrolls.
	if select.dragging
		&& let Some(view) = select.view
		&& let Ok((_, view_node, view_transform, _, mut scroll)) = views.get_mut(view)
	{
		let point = physical(select.pointer);
		let bounds = rect_of(view_node, view_transform);
		let beyond = if point.y < bounds.min.y {
			(point.y - bounds.min.y) * scale
		} else if point.y > bounds.max.y {
			(point.y - bounds.max.y) * scale
		} else {
			0.0
		};
		if beyond != 0.0 {
			let max = ((view_node.content_size().y - view_node.size().y) * scale).max(0.0);
			let y = scroll.0.y.min(max);
			scroll.0.y = (y + beyond * EDGE_SCROLL * time.delta_secs()).clamp(0.0, max);
		}
		let mut order = Vec::new();
		texts_in(view, &children, &texts, &mut order);
		let probe = Vec2::new(point.x, point.y.clamp(bounds.min.y, bounds.max.y));
		let target = order
			.iter()
			.copied()
			.find(|e| {
				texts
					.get(*e)
					.is_ok_and(|item| item.3.get() && rect_of(item.1, item.2).contains(probe))
			})
			.or_else(|| nearest(probe, &order, &texts));
		if let Some(entity) = target {
			let offset = offset_at(probe, &texts.get(entity).unwrap());
			if select.focus != Some((entity, offset)) {
				select.focus = Some((entity, offset));
			}
		}
	}

	// The selected ranges, node by node in document order.
	let mut ranges: Vec<(Entity, usize, usize)> = Vec::new();
	if let (Some(view), Some(anchor), Some(focus)) = (select.view, select.anchor, select.focus)
		&& anchor != focus
	{
		let mut order = Vec::new();
		texts_in(view, &children, &texts, &mut order);
		let index: HashMap<Entity, usize> = order.iter().enumerate().map(|(i, e)| (*e, i)).collect();
		if let (Some(&ai), Some(&fi)) = (index.get(&anchor.0), index.get(&focus.0)) {
			let (start, end) = if (ai, anchor.1) <= (fi, focus.1) {
				(anchor, focus)
			} else {
				(focus, anchor)
			};
			let (si, ei) = (ai.min(fi), ai.max(fi));
			for (i, entity) in order.iter().enumerate().take(ei + 1).skip(si) {
				let from = if i == si { start.1 } else { 0 };
				let to = if i == ei { end.1 } else { usize::MAX };
				ranges.push((*entity, from, to));
			}
		}
	}

	// The text, for Ctrl+C: nodes side by side are joined by a tab (table
	// cells), stacked ones by a newline.
	let mut text = String::new();
	let mut last_rect: Option<Rect> = None;
	for (entity, from, to) in &ranges {
		let Ok(item) = texts.get(*entity) else {
			continue;
		};
		let full = node_text(*entity, item.0, &strings);
		let to = (*to).min(full.len());
		let from = (*from).min(to);
		let (Some(piece), rect) = (full.get(from..to), rect_of(item.1, item.2)) else {
			continue;
		};
		if let Some(last) = last_rect {
			text.push(if rect.min.y < last.max.y - 2.0 && rect.min.x >= last.max.x - 2.0 {
				'\t'
			} else {
				'\n'
			});
		}
		text.push_str(piece);
		last_rect = Some(rect);
	}
	select.text = text;

	// Holding Ctrl over a link shows a hand.
	let over_link = ctrl
		&& !link.auto.active()
		&& sheets.is_empty()
		&& views
			.iter()
			.find(|(_, node, transform, vis, _)| {
				vis.get() && rect_of(node, transform).contains(physical(select.pointer))
			})
			.is_some_and(|(view, ..)| {
				link_under(physical(select.pointer), view, &children, &texts, &strings, &link.spans)
					.is_some()
			});
	if over_link != link.links.hand
		&& let Ok(window) = link.window.single()
	{
		link.links.hand = over_link;
		commands.entity(window).insert(if over_link {
			CursorIcon::from(SystemCursorIcon::Pointer)
		} else {
			CursorIcon::default()
		});
	}
	if ctrl && keys.just_pressed(KeyCode::KeyC) && !select.text.is_empty() {
		match clipboard.set_text(select.text.clone()) {
			Ok(()) => toasts.push("Copied", ToastLevel::Info),
			Err(error) => toasts.push(format!("Couldn't copy: {error:?}"), ToastLevel::Err),
		}
	}

	// Highlights: parley's selection boxes for each range, clipped like the
	// text, as an overlay in logical px.
	let mut boxes: Vec<Rect> = Vec::new();
	for (entity, from, to) in &ranges {
		let Ok(item) = texts.get(*entity) else {
			continue;
		};
		let (block, node, transform, vis, clip, _) = item;
		if !vis.get() {
			continue;
		}
		let drawn = drawn_layout(block.buffer(), &item);
		let layout = &drawn;
		let len = node_text(*entity, block, &strings).len();
		let (from, to) = ((*from).min(len), (*to).min(len));
		if from >= to {
			continue;
		}
		let selection = Selection::new(
			Cursor::from_byte_index(layout, from, Affinity::Downstream),
			Cursor::from_byte_index(layout, to, Affinity::Upstream),
		);
		let origin = transform.translation + node.content_box().min;
		let Some(visible) = visible_area(clip, rect_of(node, transform)) else {
			continue;
		};
		for (bounds, _) in selection.geometry(layout) {
			let rect = Rect::new(
				origin.x + bounds.x0 as f32,
				origin.y + bounds.y0 as f32,
				origin.x + bounds.x1 as f32,
				origin.y + bounds.y1 as f32,
			)
			.intersect(visible);
			if rect.width() > 0.5 && rect.height() > 0.5 {
				boxes.push(Rect { min: rect.min * scale, max: rect.max * scale });
			}
		}
	}
	draw_highlights(&mut commands, &mut select, &mut nodes, &theme, &boxes);
}

/// Opening links: with the desktop's handler, or (tests, screenshots) only
/// recorded.
#[derive(Resource, Default)]
pub struct Links {
	pub record_only: bool,
	pub opened:      Vec<String>,
	/// The pointer shows a hand (Ctrl over a link).
	hand:            bool,
}

impl Links {
	pub fn new(record_only: bool) -> Self {
		Self { record_only, ..default() }
	}

	pub fn open(&mut self, url: &str) {
		self.opened.push(url.to_owned());
		if !self.record_only {
			crate::util::open_external(url);
		}
	}
}

/// What link handling reads (a bundle: systems take at most 16 parameters).
#[derive(bevy::ecs::system::SystemParam)]
pub struct LinkParams<'w, 's> {
	spans:  Query<'w, 's, &'static LinkSpan>,
	links:  ResMut<'w, Links>,
	auto:   Res<'w, AutoScroll>,
	window: Query<'w, 's, Entity, With<PrimaryWindow>>,
}

/// The link under `point` (physical px) in transcript `view`: a Markdown
/// link's URL, else a bare `http(s)://` / `www.` URL around that character
/// (in prose, code or tool output).
fn link_under(
	point: Vec2,
	view: Entity,
	children: &Query<&Children>,
	texts: &Query<TextItem, With<Text>>,
	strings: &Query<AnyOf<(&Text, &TextSpan)>>,
	spans: &Query<&LinkSpan>,
) -> Option<String> {
	let mut order = Vec::new();
	texts_in(view, children, texts, &mut order);
	let entity = order.into_iter().find(|e| {
		texts
			.get(*e)
			.is_ok_and(|item| item.3.get() && rect_of(item.1, item.2).contains(point))
	})?;
	let item = texts.get(entity).ok()?;
	let origin = item.2.translation + item.1.content_box().min;
	let local = point - origin;
	let layout = drawn_layout(item.0.buffer(), &item);
	// Past the end of a line is not on its last word.
	let cursor = Cursor::from_point(&layout, local.x, local.y);
	let geometry = cursor.geometry(&layout, 1.0);
	if (local.x - geometry.x0 as f32).abs() > 24.0 && local.x > geometry.x0 as f32 {
		return None;
	}
	let offset = cursor.index();
	let mut start = 0;
	for part in item.0.entities() {
		let len = match strings.get(part.entity) {
			Ok((Some(text), _)) => text.0.len(),
			Ok((None, Some(span))) => span.0.len(),
			_ => 0,
		};
		if (start..start + len).contains(&offset)
			&& let Ok(link) = spans.get(part.entity)
		{
			return Some(link.0.clone());
		}
		start += len;
	}
	bare_url_at(&node_text(entity, item.0, strings), offset)
}

/// A bare URL containing byte `offset` of `text`, trimmed of the punctuation
/// that usually follows one in prose.
pub fn bare_url_at(text: &str, offset: usize) -> Option<String> {
	let boundary = |c: char| c.is_whitespace() || "\"'`<>|".contains(c);
	let offset = offset.min(text.len());
	let start = text[..offset]
		.rfind(boundary)
		.map_or(0, |i| i + text[i..].chars().next().map_or(1, char::len_utf8));
	let end = text[offset..]
		.find(boundary)
		.map_or(text.len(), |i| offset + i);
	let token = text.get(start..end)?;
	let token = token.trim_start_matches(['(', '[', '{']);
	let mut token = token.trim_end_matches(['.', ',', ';', ':', '!', '?']);
	// A closing bracket the URL did not open belongs to the prose.
	for (open, close) in [('(', ')'), ('[', ']'), ('{', '}')] {
		while token.ends_with(close) && token.matches(open).count() < token.matches(close).count() {
			token = &token[..token.len() - 1];
		}
	}
	let token = token.trim_end_matches(['.', ',', ';', ':', '!', '?']);
	if token.starts_with("http://") || token.starts_with("https://") {
		(token.len() > "https://".len()).then(|| token.to_owned())
	} else if token.starts_with("www.") && token.len() > 4 {
		Some(format!("https://{token}"))
	} else {
		None
	}
}

/// The part of `rect` (physical px) its clips leave visible; `None` when
/// clipped away. Each clip rect is in its clipping node's local space.
fn visible_area(clip: Option<&CalculatedClip>, rect: Rect) -> Option<Rect> {
	match clip {
		None => Some(rect),
		Some(CalculatedClip::FullyClipped) => None,
		Some(CalculatedClip::Rects(rects)) => {
			let mut out = rect;
			for clip in rects {
				let to_world = clip.world_to_clip_local.inverse();
				let a = to_world.transform_point2(clip.rect.min);
				let b = to_world.transform_point2(clip.rect.max);
				out = out.intersect(Rect::from_corners(a, b));
			}
			(!out.is_empty()).then_some(out)
		},
	}
}

/// The text node nearest to `point` (by distance to its box).
fn nearest(point: Vec2, order: &[Entity], texts: &Query<TextItem, With<Text>>) -> Option<Entity> {
	order
		.iter()
		.copied()
		.filter_map(|e| {
			let item = texts.get(e).ok()?;
			if !item.3.get() || item.1.size().y <= 0.0 {
				return None;
			}
			let rect = rect_of(item.1, item.2);
			let dx = (rect.min.x - point.x).max(point.x - rect.max.x).max(0.0);
			let dy = (rect.min.y - point.y).max(point.y - rect.max.y).max(0.0);
			Some((e, dy * 4.0 + dx))
		})
		.min_by(|a, b| a.1.total_cmp(&b.1))
		.map(|(e, _)| e)
}

fn draw_highlights(
	commands: &mut Commands,
	select: &mut TextSelect,
	nodes: &mut Query<(&mut Node, &mut Visibility), Without<TranscriptView>>,
	theme: &Theme,
	boxes: &[Rect],
) {
	if boxes.is_empty() && select.highlights.is_empty() {
		return;
	}
	let layer = *select.layer.get_or_insert_with(|| {
		commands
			.spawn((
				Node {
					position_type: PositionType::Absolute,
					width: percent(100),
					height: percent(100),
					..default()
				},
				// Above the conversation, below sheets and menus.
				GlobalZIndex(5),
				Pickable::IGNORE,
			))
			.id()
	});
	let color = theme.p.accent.with_alpha(0.32);
	while select.highlights.len() < boxes.len() {
		let entity = commands
			.spawn((
				Node { position_type: PositionType::Absolute, ..default() },
				BackgroundColor(color),
				Pickable::IGNORE,
				ChildOf(layer),
			))
			.id();
		select.highlights.push(entity);
	}
	for (i, entity) in select.highlights.iter().enumerate() {
		let Ok((mut node, mut visibility)) = nodes.get_mut(*entity) else {
			// Spawned this frame: placed next frame.
			continue;
		};
		match boxes.get(i) {
			Some(rect) => {
				let want = (px(rect.min.x), px(rect.min.y), px(rect.width()), px(rect.height()));
				if (node.left, node.top, node.width, node.height) != want {
					(node.left, node.top, node.width, node.height) = want;
				}
				visibility.set_if_neq(Visibility::Inherited);
			},
			None => {
				visibility.set_if_neq(Visibility::Hidden);
			},
		}
	}
}

#[cfg(test)]
mod tests {
	use super::bare_url_at;

	#[test]
	fn finds_bare_urls() {
		let text = "bound to http://100.73.157.51:4173 (tailscale IP, per server.port).";
		let at = text.find("100.73").unwrap();
		assert_eq!(bare_url_at(text, at).as_deref(), Some("http://100.73.157.51:4173"));
		let text = "see (https://en.wikipedia.org/wiki/Rust_(language)), then www.example.com.";
		assert_eq!(
			bare_url_at(text, text.find("wikipedia").unwrap()).as_deref(),
			Some("https://en.wikipedia.org/wiki/Rust_(language)")
		);
		assert_eq!(
			bare_url_at(text, text.find("example").unwrap()).as_deref(),
			Some("https://www.example.com")
		);
		assert_eq!(bare_url_at(text, text.find("then").unwrap()), None);
		assert_eq!(bare_url_at("proc://jobfinder-server", 3), None);
	}
}
