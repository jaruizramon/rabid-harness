//! The pane tree on screen: `.split.h` / `.split.v` with 6px dividers, panes
//! with a focus ring.

use bevy::{
	input::mouse::{MouseScrollUnit, MouseWheel},
	picking::hover::HoverMap,
	prelude::*,
};

use crate::{
	artifacts_view, chat,
	layout::{Dir, Layout, LayoutNode, NodeId, PaneContent, PaneId},
	placeholder,
	theme::{self, Theme},
};

#[derive(Component)]
pub struct LayoutHost {
	rendered: u64,
}

#[derive(Component)]
pub struct PaneRoot {
	pub pane: PaneId,
}

#[derive(Component)]
pub struct SplitChild {
	split: NodeId,
	first: bool,
}

#[derive(Component)]
pub struct Divider {
	split: NodeId,
	dir:   Dir,
}

/// Opacity applied to a subtree's text and backgrounds (CSS `opacity`).
#[derive(Component)]
pub struct Faded(pub f32);

/// `.chip.caibi.on`: rainbow text while the watchdog verdict sticks.
#[derive(Component)]
pub struct Rainbow;

pub fn spawn_host(commands: &mut Commands, parent: Entity) {
	commands.spawn((
		Node { flex_grow: 1.0, min_height: px(0), width: percent(100), ..default() },
		LayoutHost { rendered: u64::MAX },
		ChildOf(parent),
	));
}

/// Rebuild the pane tree when the layout's structure changed.
pub fn render_layout(
	mut commands: Commands,
	layout: Res<Layout>,
	theme: Res<Theme>,
	mut host: Query<(Entity, &mut LayoutHost)>,
) {
	let Ok((entity, mut host)) = host.single_mut() else {
		return;
	};
	if host.rendered == layout.generation {
		return;
	}
	host.rendered = layout.generation;
	crate::trace::count(&crate::trace::LAYOUT);
	commands.entity(entity).despawn_related::<Children>();
	build(&mut commands, entity, layout.root, &layout, &theme);
}

fn build(
	commands: &mut Commands,
	parent: Entity,
	node: NodeId,
	layout: &Layout,
	theme: &Theme,
) -> Entity {
	match layout.nodes.get(&node) {
		Some(LayoutNode::Split { dir, ratio, a, b }) => {
			let row = *dir == Dir::H;
			let split = commands
				.spawn((
					Node {
						flex_direction: if row {
							FlexDirection::Row
						} else {
							FlexDirection::Column
						},
						flex_grow: 1.0,
						flex_basis: px(0),
						min_width: px(0),
						min_height: px(0),
						..default()
					},
					ChildOf(parent),
				))
				.id();
			let a_entity = build(commands, split, *a, layout, theme);
			commands
				.entity(a_entity)
				.insert(SplitChild { split: node, first: true });
			set_grow(commands, a_entity, *ratio);
			commands
				.spawn((
					Node {
						width: if row {
							px(theme::DIVIDER)
						} else {
							percent(100)
						},
						height: if row {
							percent(100)
						} else {
							px(theme::DIVIDER)
						},
						flex_shrink: 0.0,
						..default()
					},
					BackgroundColor(theme.p.hair),
					Divider { split: node, dir: *dir },
					ChildOf(split),
				))
				.observe(on_divider_drag)
				.observe(on_divider_click);
			let b_entity = build(commands, split, *b, layout, theme);
			commands
				.entity(b_entity)
				.insert(SplitChild { split: node, first: false });
			set_grow(commands, b_entity, 1.0 - *ratio);
			split
		},
		Some(LayoutNode::Pane(pane)) => {
			let pane = *pane;
			let root = commands
				.spawn((
					Node {
						flex_direction: FlexDirection::Column,
						flex_grow: 1.0,
						flex_basis: px(0),
						min_width: px(0),
						min_height: px(0),
						overflow: Overflow::clip(),
						..default()
					},
					BackgroundColor(theme.p.bg),
					Outline { width: px(0), offset: px(-2), color: Color::NONE },
					PaneRoot { pane },
					ChildOf(parent),
				))
				.observe(move |_press: On<PointerPress>, mut layout: ResMut<Layout>| {
					if layout.focus != pane {
						layout.focus = pane;
					}
				})
				.id();
			match layout.panes.get(&pane) {
				Some(PaneContent::Chat { session }) => {
					chat::spawn(commands, root, pane, *session, theme)
				},
				Some(PaneContent::Artifacts { session, pinned }) => {
					artifacts_view::spawn(commands, root, pane, *session, pinned.clone(), theme)
				},
				Some(PaneContent::Placeholder { cwd }) => {
					placeholder::spawn(commands, root, pane, cwd, theme)
				},
				None => {},
			}
			root
		},
		None => commands.spawn((Node::default(), ChildOf(parent))).id(),
	}
}

fn set_grow(commands: &mut Commands, entity: Entity, grow: f32) {
	commands
		.entity(entity)
		.entry::<Node>()
		.and_modify(move |mut node| {
			node.flex_grow = grow.max(0.01);
		});
}

fn on_divider_drag(
	drag: On<PointerDrag>,
	dividers: Query<(&Divider, &ChildOf)>,
	computed: Query<&ComputedNode>,
	mut layout: ResMut<Layout>,
) {
	let Ok((divider, parent)) = dividers.get(drag.entity) else {
		return;
	};
	let Ok(container) = computed.get(parent.parent()) else {
		return;
	};
	let size = container.size() * container.inverse_scale_factor();
	let (delta, total) = match divider.dir {
		Dir::H => (drag.delta.x, size.x),
		Dir::V => (drag.delta.y, size.y),
	};
	if total > 1.0 {
		let ratio = layout.ratio(divider.split) + delta / total;
		layout.set_ratio(divider.split, ratio);
	}
}

fn on_divider_click(
	click: On<PointerClick>,
	dividers: Query<&Divider>,
	mut layout: ResMut<Layout>,
) {
	if click.count >= 2
		&& let Ok(divider) = dividers.get(click.entity)
	{
		layout.set_ratio(divider.split, 0.5);
	}
}

/// Apply ratio changes without rebuilding panes.
pub fn apply_ratios(
	layout: Res<Layout>,
	mut children: Query<(&SplitChild, &mut Node)>,
	mut seen: Local<u64>,
) {
	if *seen == layout.ratio_generation {
		return;
	}
	*seen = layout.ratio_generation;
	for (child, mut node) in &mut children {
		let ratio = layout.ratio(child.split);
		node.flex_grow = if child.first { ratio } else { 1.0 - ratio }.max(0.01);
	}
}

/// The focused pane gets the `--ring` outline (only when there is more than one
/// pane).
pub fn focus_ring(
	layout: Res<Layout>,
	theme: Res<Theme>,
	mut panes: Query<(&PaneRoot, &mut Outline)>,
) {
	if !layout.is_changed() {
		return;
	}
	let many = layout.panes.len() > 1;
	for (pane, mut outline) in &mut panes {
		let focused = many && pane.pane == layout.focus;
		outline.width = px(if focused { 2.0 } else { 0.0 });
		outline.color = if focused { theme.p.ring } else { Color::NONE };
	}
}

const LINE_HEIGHT: f32 = 24.0;

/// Mouse wheel over a scrollable node scrolls it (the `scroll` example's
/// routing).
pub fn wheel_scroll(
	mut wheel: MessageReader<MouseWheel>,
	hover: Res<HoverMap>,
	parents: Query<&ChildOf>,
	mut scrollables: Query<(
		&mut ScrollPosition,
		&Node,
		&ComputedNode,
		Option<&mut chat::TranscriptView>,
		Option<&chat::ThinkBox>,
	)>,
	mut thinking: ResMut<chat::ThinkScroll>,
) {
	for event in wheel.read() {
		let mut dy = -event.y;
		if event.unit == MouseScrollUnit::Line {
			dy *= LINE_HEIGHT;
		}
		let Some(start) = hover.values().flat_map(|m| m.keys().copied()).next() else {
			continue;
		};
		// Walk up from the hovered node to the nearest vertical scroller that
		// can still move this way (an inner box at its end hands over to the
		// transcript).
		let mut current = Some(start);
		while let Some(entity) = current {
			if let Ok((mut scroll, node, computed, view, think)) = scrollables.get_mut(entity)
				&& node.overflow.y == OverflowAxis::Scroll
			{
				let max = ((computed.content_size().y - computed.size().y)
					* computed.inverse_scale_factor())
				.max(0.0);
				let from = scroll.0.y.min(max);
				let to = (from + dy).clamp(0.0, max);
				let inner = think.is_some();
				if !(inner && (to - from).abs() < 0.5) {
					scroll.0.y = to;
					if let Some(mut view) = view {
						view.stick = to >= max - 4.0;
					}
					if let Some(think) = think {
						if think.live && to >= max - 4.0 {
							// Back at the newest line: follow it again.
							thinking.0.remove(&think.key);
						} else {
							thinking.0.insert(think.key, to);
						}
					}
					break;
				}
			}
			current = parents.get(entity).ok().map(ChildOf::parent);
		}
	}
}

/// Pulse `.dot.live` (opacity 1 → 0.35 → 1 over 1.2 s).
pub fn pulse(
	time: Res<Time>,
	theme: Res<Theme>,
	mut dots: Query<(&mut BackgroundColor, Option<&mut TextColor>), With<chat::LiveDot>>,
) {
	let phase = (time.elapsed_secs() / theme::PULSE_SECS * std::f32::consts::TAU).cos() * 0.5 + 0.5;
	let alpha = if theme.reduced_motion {
		1.0
	} else {
		0.35 + 0.65 * phase
	};
	for (mut bg, text) in &mut dots {
		if bg.0 != Color::NONE {
			bg.0.set_alpha(alpha);
		}
		if let Some(mut text) = text {
			text.0.set_alpha(alpha);
		}
	}
}

/// CSS `opacity` on a subtree: fade its text once after spawn.
pub fn apply_fade(
	added: Query<(Entity, &Faded), Added<Faded>>,
	children: Query<&Children>,
	mut texts: Query<&mut TextColor>,
) {
	for (root, fade) in &added {
		for entity in std::iter::once(root).chain(children.iter_descendants(root)) {
			if let Ok(mut color) = texts.get_mut(entity) {
				let a = color.0.alpha();
				color.0.set_alpha(a * fade.0);
			}
		}
	}
}

/// `caibi-hue`: cycle the CAIBI chip's text through the rainbow.
pub fn rainbow(
	time: Res<Time>,
	chips: Query<&Children, With<Rainbow>>,
	mut texts: Query<&mut TextColor>,
) {
	let hue = (time.elapsed_secs() / 1.5 * 360.0) % 360.0;
	for children in &chips {
		for child in children {
			if let Ok(mut color) = texts.get_mut(*child) {
				color.0 = Color::hsl(hue, 0.85, 0.62);
			}
		}
	}
}
