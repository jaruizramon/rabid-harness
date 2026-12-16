//! Smallest Bevy window, to tell driver/compositor problems from app problems.
use bevy::prelude::*;

fn main() {
	App::new()
		.add_plugins(DefaultPlugins)
		.add_systems(Startup, |mut commands: Commands| {
			commands.spawn(Camera2d);
			commands.spawn((
				Node { width: px(200), height: px(100), ..default() },
				BackgroundColor(Color::srgb(0.9, 0.3, 0.7)),
			));
		})
		.add_systems(Update, |time: Res<Time>, mut exit: MessageWriter<AppExit>| {
			if time.elapsed_secs() > 5.0 {
				exit.write(AppExit::Success);
			}
		})
		.run();
}
