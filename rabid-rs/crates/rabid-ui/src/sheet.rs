//! `.sheet` + `.scrim`: the modal surface for menus and dialogs (centred, as
//! the web does at `min-width: 700px`).

use bevy::{prelude::*, text::EditableText};

use crate::theme::{self, Theme};

/// Marks a sheet layer so it can be found and closed.
#[derive(Component)]
pub struct SheetLayer;

/// Ask a sheet's owner to close it: the × button, a click on the scrim, or Esc.
/// Owners observe it on the layer entity (dialogs answer `cancelled`, menus
/// just close).
#[derive(EntityEvent, Clone, Copy)]
pub struct SheetClose {
	pub entity: Entity,
}

/// Spawn scrim + sheet; returns (layer, body). Clicking the scrim or the ×
/// triggers [`SheetClose`] on the layer.
pub fn spawn(commands: &mut Commands, theme: &Theme, title: &str, z: i32) -> (Entity, Entity) {
	spawn_sized(commands, theme, title, z, 560.0)
}

/// [`spawn`] with a card width.
pub fn spawn_sized(
	commands: &mut Commands,
	theme: &Theme,
	title: &str,
	z: i32,
	width: f32,
) -> (Entity, Entity) {
	let p = &theme.p;
	let layer = commands
		.spawn((
			Node {
				position_type: PositionType::Absolute,
				left: px(0),
				right: px(0),
				top: px(0),
				bottom: px(0),
				align_items: AlignItems::Center,
				justify_content: JustifyContent::Center,
				..default()
			},
			BackgroundColor(Color::BLACK.with_alpha(0.45)),
			GlobalZIndex(z),
			SheetLayer,
		))
		.observe(|click: On<PointerClick>, mut commands: Commands| {
			commands.trigger(SheetClose { entity: click.entity });
		})
		.id();
	let sheet = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				width: px(width),
				max_width: percent(92),
				max_height: percent(86),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(16.0),
				overflow: Overflow::clip(),
				..default()
			},
			BackgroundColor(p.bg_raised),
			BorderColor::all(p.hair),
			ChildOf(layer),
		))
		.observe(|mut click: On<PointerClick>| click.propagate(false))
		.id();
	let header = commands
		.spawn((
			Node {
				padding: UiRect::new(px(16), px(8), px(8), px(8)),
				border: UiRect::bottom(px(1)),
				align_items: AlignItems::Center,
				column_gap: px(8),
				..default()
			},
			BorderColor::all(p.hair),
			ChildOf(sheet),
		))
		.id();
	let mut font = theme.ui(17.0);
	font.weight = FontWeight::SEMIBOLD;
	commands.spawn((
		Text::new(title),
		font,
		TextColor(p.fg),
		Node { flex_grow: 1.0, ..default() },
		ChildOf(header),
	));
	// × close (the web's sheet close button).
	commands
		.spawn((
			theme::button_node(true),
			BackgroundColor(Color::NONE),
			BorderColor::all(Color::NONE),
			crate::script::TestId("sheet-close"),
			ChildOf(header),
		))
		.with_child((theme.mono_text("×", 18.0, p.fg_muted), Pickable::IGNORE))
		.observe(move |mut click: On<PointerClick>, mut commands: Commands| {
			click.propagate(false);
			commands.trigger(SheetClose { entity: layer });
		});
	let body = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				row_gap: px(8),
				padding: UiRect::all(px(16)),
				overflow: Overflow::scroll_y(),
				..default()
			},
			ScrollPosition::default(),
			ChildOf(sheet),
		))
		.id();
	(layer, body)
}

/// `.item`: a full-width list button with title and optional meta line.
pub fn item(
	commands: &mut Commands,
	parent: Entity,
	theme: &Theme,
	title: &str,
	meta: Option<&str>,
) -> Entity {
	let p = &theme.p;
	let item = commands
		.spawn((
			Node {
				flex_direction: FlexDirection::Column,
				padding: UiRect::axes(px(12), px(10)),
				min_height: px(theme::TAP),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(theme::RADIUS),
				justify_content: JustifyContent::Center,
				..default()
			},
			BackgroundColor(p.bg_raised),
			BorderColor::all(p.hair),
			ChildOf(parent),
		))
		.id();
	let mut font = theme.ui(theme::BODY);
	font.weight = FontWeight::MEDIUM;
	commands.spawn((Text::new(title), font, TextColor(p.fg), ChildOf(item)));
	if let Some(meta) = meta.filter(|m| !m.is_empty()) {
		commands.spawn((theme.text(meta, theme::META, p.fg_muted), ChildOf(item)));
	}
	item
}

/// `.btn` with a label; `primary` uses the accent fill, `danger` the error
/// outline.
pub fn button(
	commands: &mut Commands,
	parent: Entity,
	theme: &Theme,
	label: &str,
	primary: bool,
	danger: bool,
) -> Entity {
	let p = &theme.p;
	let (bg, border, fg) = if primary {
		(p.accent, Color::NONE, Color::WHITE)
	} else if danger {
		(p.bg_raised, p.err.with_alpha(0.45), p.err)
	} else {
		(p.bg_raised, p.hair, p.fg)
	};
	let button = commands
		.spawn((
			theme::button_node(false),
			BackgroundColor(bg),
			BorderColor::all(border),
			ChildOf(parent),
		))
		.id();
	let mut font = theme.ui(theme::BODY);
	if primary {
		font.weight = FontWeight::SEMIBOLD;
	}
	commands.spawn((Text::new(label), font, TextColor(fg), ChildOf(button)));
	button
}

/// `<footer>`: right-aligned button row.
pub fn footer(commands: &mut Commands, parent: Entity) -> Entity {
	commands
		.spawn((
			Node {
				justify_content: JustifyContent::FlexEnd,
				column_gap: px(8),
				margin: UiRect::top(px(8)),
				..default()
			},
			ChildOf(parent),
		))
		.id()
}

/// Esc closes the topmost sheet, unless that sheet has a text field: fields
/// handle Esc themselves (the model picker clears its search first, dialog
/// inputs cancel).
pub fn escape_closes_sheet(
	keys: Res<ButtonInput<KeyCode>>,
	mut commands: Commands,
	layers: Query<(Entity, &GlobalZIndex), With<SheetLayer>>,
	children: Query<&Children>,
	fields: Query<(), With<EditableText>>,
) {
	if !keys.just_pressed(KeyCode::Escape) {
		return;
	}
	let Some((top, _)) = layers.iter().max_by_key(|(_, z)| z.0) else {
		return;
	};
	if !children.iter_descendants(top).any(|e| fields.contains(e)) {
		commands.trigger(SheetClose { entity: top });
	}
}
