//! `.toasts`: transient messages, bottom-centre, newest last.

use std::time::{Duration, Instant};

use bevy::prelude::*;

use crate::{
	session::ToastLevel,
	theme::{self, Theme},
};

#[derive(Resource, Default)]
pub struct Toasts {
	items:      Vec<(String, ToastLevel, Instant)>,
	generation: u64,
}

impl Toasts {
	pub fn push(&mut self, text: impl Into<String>, level: ToastLevel) {
		let text = text.into();
		if text.trim().is_empty() {
			return;
		}
		self.items.push((text, level, Instant::now()));
		if self.items.len() > 5 {
			self.items.remove(0);
		}
		self.generation += 1;
	}
}

#[derive(Component)]
pub struct ToastLayer {
	rendered: u64,
}

pub fn spawn_layer(commands: &mut Commands) {
	commands.spawn((
		Node {
			position_type: PositionType::Absolute,
			bottom: px(96),
			left: percent(50),
			width: px(560),
			margin: UiRect::left(px(-280)),
			flex_direction: FlexDirection::Column,
			row_gap: px(6),
			..default()
		},
		GlobalZIndex(50),
		Pickable::IGNORE,
		ToastLayer { rendered: u64::MAX },
	));
}

pub fn render_toasts(
	mut commands: Commands,
	mut toasts: ResMut<Toasts>,
	theme: Res<Theme>,
	mut layer: Query<(Entity, &mut ToastLayer)>,
) {
	let lifetime = |level: ToastLevel| match level {
		ToastLevel::Err => Duration::from_secs(7),
		_ => Duration::from_secs(4),
	};
	let before = toasts.items.len();
	toasts
		.items
		.retain(|(_, level, at)| at.elapsed() < lifetime(*level));
	if toasts.items.len() != before {
		toasts.generation += 1;
	}
	let Ok((entity, mut view)) = layer.single_mut() else {
		return;
	};
	if view.rendered == toasts.generation {
		return;
	}
	view.rendered = toasts.generation;
	commands.entity(entity).despawn_related::<Children>();
	let p = &theme.p;
	for (text, level, _) in &toasts.items {
		let border = match level {
			ToastLevel::Err => p.err,
			ToastLevel::Warn => p.warn,
			ToastLevel::Info => p.hair,
		};
		let toast = commands
			.spawn((
				Node {
					padding: UiRect::axes(px(14), px(10)),
					border: UiRect::all(px(1)),
					border_radius: theme::radius(theme::RADIUS),
					..default()
				},
				BackgroundColor(p.bg_overlay),
				BorderColor::all(border),
				Pickable::IGNORE,
				ChildOf(entity),
			))
			.id();
		commands.spawn((theme.text(text.clone(), 14.0, p.fg), Pickable::IGNORE, ChildOf(toast)));
	}
}
