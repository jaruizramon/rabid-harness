//! `rabid-rs [dirs…] [--continue] [--light] [--script steps.txt] [--screenshot
//! out.png [--after secs]] [-- harness args…]`
//!
//! Opens the desktop UI with one conversation pane per directory (none: restore
//! the last layout, else the current directory). Until the Rust core lands,
//! each conversation runs the harness named by `$RABID_BIN` (default `rabid`)
//! in `--mode rpc-ui`.

use std::path::PathBuf;

fn main() {
	let mut options = rabid_ui::LaunchOptions { screenshot_after: 8.0, ..Default::default() };
	let mut args = std::env::args().skip(1);
	while let Some(arg) = args.next() {
		match arg.as_str() {
			"--continue" | "-c" => options.continue_latest = true,
			"--fresh" => options.fresh = true,
			"--light" => options.light = true,
			"--screenshot" => options.screenshot = args.next().map(PathBuf::from),
			"--script" => options.script = args.next().map(PathBuf::from),
			"--after" => {
				options.screenshot_after = args.next().and_then(|s| s.parse().ok()).unwrap_or(8.0)
			},
			"--" => options.harness_args.extend(args.by_ref()),
			"-h" | "--help" => {
				println!(
					"usage: rabid-rs [dirs…] [--continue] [--fresh] [--light] [--script steps.txt] \
					 [--screenshot out.png [--after secs]] [-- harness args…]"
				);
				return;
			},
			dir => options.dirs.push(
				PathBuf::from(dir)
					.canonicalize()
					.unwrap_or_else(|_| PathBuf::from(dir)),
			),
		}
	}
	rabid_ui::run(options);
}
