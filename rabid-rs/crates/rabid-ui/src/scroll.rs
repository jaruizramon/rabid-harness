//! Scrolling a conversation besides the wheel: a scrollbar to drag (or click
//! the track to page), and middle-button autoscroll as in browsers. Press the
//! middle button over anything scrollable and move: it scrolls toward the
//! pointer, faster the farther it is. Releasing after moving stops; a click
//! without moving keeps it going until the next click.

use bevy::{
	picking::{
		hover::HoverMap,
		pointer::{PointerAction, PointerButton, PointerId, PointerInput},
	},
	prelude::*,
	ui_widgets::ScrollbarThumb,
	window::{CursorIcon, PrimaryWindow, SystemCursorIcon},
};

use crate::{
	chat::{ThinkBox, ThinkScroll, TranscriptView},
	theme::Theme,
};

/// No scrolling within this many logical px of the anchor.
const DEAD_ZONE: f32 = 12.0;
/// Moving this far from the anchor before releasing makes it a drag (stops
/// on release) rather than a click (keeps scrolling).
const DRAG_PX: f32 = 8.0;

/// The scrollbar beside a transcript.
#[derive(Component)]
pub struct TranscriptScrollbar {
	pub target: Entity,
}

/// Spawn the scrollbar for `target` inside `frame` (the transcript's
/// positioned parent), over its right edge.
pub fn spawn_scrollbar(commands: &mut Commands, frame: Entity, target: Entity, theme: &Theme) {
	let bar = commands
		.spawn((
			Node {
				position_type: PositionType::Absolute,
				right: px(1),
				top: px(2),
				bottom: px(2),
				width: px(9),
				..default()
			},
			bevy::ui_widgets::Scrollbar::new(
				target,
				bevy::ui_widgets::ControlOrientation::Vertical,
				28.0,
			),
			TranscriptScrollbar { target },
			crate::script::TestId("scrollbar"),
			Visibility::Hidden,
			ChildOf(frame),
		))
		.id();
	commands.spawn((
		ScrollbarThumb { border_radius: BorderRadius::all(px(4)), ..default() },
		BackgroundColor(theme.p.border_strong.with_alpha(0.75)),
		ChildOf(bar),
	));
}

/// Show a scrollbar only when its transcript has more than fits.
pub fn scrollbar_visibility(
	mut bars: Query<(&TranscriptScrollbar, &mut Visibility)>,
	targets: Query<&ComputedNode>,
) {
	for (bar, mut visibility) in &mut bars {
		let overflow = targets
			.get(bar.target)
			.is_ok_and(|node| node.content_size().y > node.size().y + 1.0);
		visibility.set_if_neq(if overflow {
			Visibility::Inherited
		} else {
			Visibility::Hidden
		});
	}
}

/// Whoever moved a transcript (wheel, scrollbar, autoscroll, a selection
/// drag), being at the newest line follows new output again and leaving it
/// stops following.
pub fn sync_stick(
	mut views: Query<(Entity, &mut TranscriptView, &ScrollPosition, &ComputedNode)>,
	mut last: Local<std::collections::HashMap<Entity, f32>>,
) {
	last.retain(|entity, _| views.contains(*entity));
	for (entity, mut view, scroll, node) in &mut views {
		let y = scroll.0.y;
		let before = last.insert(entity, y);
		if y == f32::MAX || node.size().y <= 0.0 {
			continue;
		}
		if let Some(before) = before
			&& before != f32::MAX
			&& (before - y).abs() > 0.5
		{
			let max = ((node.content_size().y - node.size().y) * node.inverse_scale_factor()).max(0.0);
			let stick = y >= max - 4.0;
			if view.stick != stick {
				view.stick = stick;
			}
		}
	}
}

#[derive(Resource, Default)]
pub struct AutoScroll {
	target:  Option<Entity>,
	anchor:  Vec2,
	pointer: Vec2,
	/// Middle button still down since it started.
	held:    bool,
	moved:   bool,
	marker:  Option<Entity>,
}

impl AutoScroll {
	pub fn active(&self) -> bool {
		self.target.is_some()
	}
}

#[allow(clippy::too_many_arguments)]
pub fn autoscroll(
	mut commands: Commands,
	mut input: MessageReader<PointerInput>,
	mut auto: ResMut<AutoScroll>,
	hover: Res<HoverMap>,
	time: Res<Time>,
	theme: Res<Theme>,
	parents: Query<&ChildOf>,
	mut scrollables: Query<(&mut ScrollPosition, &Node, &ComputedNode, Option<&ThinkBox>)>,
	mut thinking: ResMut<ThinkScroll>,
	window: Query<Entity, With<PrimaryWindow>>,
) {
	let mut stop = false;
	for event in input.read() {
		if event.pointer_id != PointerId::Mouse {
			continue;
		}
		let at = event.location.position;
		match event.action {
			PointerAction::Move { .. } => {
				auto.pointer = at;
				if auto.active() && auto.anchor.distance(at) > DRAG_PX {
					auto.moved = true;
				}
			},
			PointerAction::Press(PointerButton::Middle) => {
				auto.pointer = at;
				if auto.active() {
					stop = true;
					continue;
				}
				// The nearest vertical scroller under the pointer that has
				// something to scroll.
				let mut current = hover.values().flat_map(|m| m.keys().copied()).next();
				while let Some(entity) = current {
					if let Ok((_, node, computed, _)) = scrollables.get(entity)
						&& node.overflow.y == OverflowAxis::Scroll
						&& computed.content_size().y > computed.size().y + 1.0
					{
						break;
					}
					current = parents.get(entity).ok().map(ChildOf::parent);
				}
				if let Some(target) = current {
					*auto = AutoScroll {
						target:  Some(target),
						anchor:  at,
						pointer: at,
						held:    true,
						moved:   false,
						marker:  auto.marker,
					};
				}
			},
			PointerAction::Release(PointerButton::Middle) => {
				auto.held = false;
				if auto.moved {
					stop = true;
				}
			},
			// Any other click ends a hands-free scroll.
			PointerAction::Press(_) if auto.active() && !auto.held => stop = true,
			_ => {},
		}
	}
	if stop {
		auto.target = None;
	}

	let marker_shown = auto.marker.is_some();
	match auto.target {
		Some(target) => {
			let Ok((mut scroll, _, computed, think)) = scrollables.get_mut(target) else {
				auto.target = None;
				return;
			};
			let dy = auto.pointer.y - auto.anchor.y;
			let past = (dy.abs() - DEAD_ZONE).max(0.0);
			// Gentle near the anchor, quick far from it.
			let speed = dy.signum() * (past * 5.0 + past * past * 0.06);
			if speed != 0.0 {
				let max = ((computed.content_size().y - computed.size().y)
					* computed.inverse_scale_factor())
				.max(0.0);
				let y = (scroll.0.y.min(max) + speed * time.delta_secs()).clamp(0.0, max);
				scroll.0.y = y;
				if let Some(think) = think {
					thinking.0.insert(think.key, y);
				}
			}
			if !marker_shown {
				let marker = spawn_marker(&mut commands, auto.anchor, &theme);
				auto.marker = Some(marker);
				if let Ok(window) = window.single() {
					commands
						.entity(window)
						.insert(CursorIcon::from(SystemCursorIcon::AllScroll));
				}
			}
		},
		None => {
			if let Some(marker) = auto.marker.take() {
				commands.entity(marker).despawn();
				if let Ok(window) = window.single() {
					commands.entity(window).insert(CursorIcon::default());
				}
			}
		},
	}
}

/// The anchor: a ring with up and down arrows where the middle button went
/// down.
fn spawn_marker(commands: &mut Commands, at: Vec2, theme: &Theme) -> Entity {
	let p = &theme.p;
	let size = 26.0;
	commands
		.spawn((
			Node {
				position_type: PositionType::Absolute,
				left: px(at.x - size / 2.0),
				top: px(at.y - size / 2.0),
				width: px(size),
				height: px(size),
				border: UiRect::all(px(1.5)),
				border_radius: BorderRadius::all(px(size / 2.0)),
				flex_direction: FlexDirection::Column,
				align_items: AlignItems::Center,
				justify_content: JustifyContent::Center,
				..default()
			},
			BackgroundColor(p.bg_raised.with_alpha(0.9)),
			BorderColor::all(p.fg_muted),
			GlobalZIndex(90),
			Pickable::IGNORE,
			crate::script::TestId("autoscroll"),
		))
		.with_children(|ring| {
			ring.spawn((theme.text("▲", 7.0, p.fg_muted), Pickable::IGNORE));
			ring.spawn((theme.text("▼", 7.0, p.fg_muted), Pickable::IGNORE));
		})
		.id()
}
