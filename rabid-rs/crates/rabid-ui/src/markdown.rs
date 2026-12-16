//! `.markdown-content` in Bevy UI: CommonMark (+ tables, strikethrough) to text
//! nodes.
//!
//! Prose uses the UI face, code the mono face on `--bg-inset`
//! (`.markdown-content pre`), headings `--mdHeading` (accent), links `--link`,
//! quotes muted with a `--mdQuoteBorder` rule.

use bevy::{prelude::*, text::FontStyle};
use pulldown_cmark::{Alignment, CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};

use crate::theme::{self, Theme};

#[derive(Clone, Default)]
struct Inline {
	bold:   bool,
	italic: bool,
	code:   bool,
	/// Inside a link: its URL (Ctrl+click opens it).
	link:   Option<std::sync::Arc<str>>,
	strike: bool,
}

/// A span that is a link: Ctrl+click opens `0`.
#[derive(Component, Clone, Debug)]
pub struct LinkSpan(pub String);

/// A run of styled text inside one block.
struct Run {
	text:  String,
	style: Inline,
}

enum Block {
	Para {
		runs:    Vec<Run>,
		heading: Option<HeadingLevel>,
		quote:   bool,
		indent:  usize,
		bullet:  Option<String>,
	},
	Code {
		text: String,
		lang: Option<String>,
	},
	/// A GFM table: column alignments, header cells, body rows (cells keep
	/// their inline styling).
	Table {
		aligns: Vec<Alignment>,
		head:   Vec<Vec<Run>>,
		rows:   Vec<Vec<Vec<Run>>>,
	},
	Rule,
}

/// Spawn rendered markdown as children of `parent`.
pub fn spawn(
	commands: &mut Commands,
	parent: Entity,
	source: &str,
	theme: &Theme,
	base_color: Color,
) {
	for block in parse(source) {
		spawn_block(commands, parent, block, theme, base_color);
	}
}

fn parse(source: &str) -> Vec<Block> {
	let mut options = Options::empty();
	options
		.insert(Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS);
	let mut blocks = Vec::new();
	let mut runs: Vec<Run> = Vec::new();
	let mut style = Inline::default();
	let mut heading = None;
	let mut quote = 0usize;
	// Stack of lists: Some(next number) for ordered, None for bullets.
	let mut lists: Vec<Option<u64>> = Vec::new();
	let mut bullet: Option<String> = None;
	let mut code: Option<String> = None;
	let mut code_lang: Option<String> = None;
	let mut table_aligns: Vec<Alignment> = Vec::new();
	let mut table_head: Vec<Vec<Run>> = Vec::new();
	let mut table_rows: Vec<Vec<Vec<Run>>> = Vec::new();
	let mut table_row: Vec<Vec<Run>> = Vec::new();
	let mut table_cell: Vec<Run> = Vec::new();
	let mut in_table = false;

	let flush = |runs: &mut Vec<Run>,
	             blocks: &mut Vec<Block>,
	             heading: &mut Option<HeadingLevel>,
	             quote: usize,
	             indent: usize,
	             bullet: &mut Option<String>| {
		if runs.iter().any(|r| !r.text.trim().is_empty()) || bullet.is_some() {
			blocks.push(Block::Para {
				runs: std::mem::take(runs),
				heading: heading.take(),
				quote: quote > 0,
				indent,
				bullet: bullet.take(),
			});
		} else {
			runs.clear();
		}
	};

	for event in Parser::new_ext(source, options) {
		if in_table {
			match event {
				Event::End(TagEnd::Table) => {
					in_table = false;
					blocks.push(Block::Table {
						aligns: std::mem::take(&mut table_aligns),
						head:   std::mem::take(&mut table_head),
						rows:   std::mem::take(&mut table_rows),
					});
				},
				Event::End(TagEnd::TableCell) => table_row.push(std::mem::take(&mut table_cell)),
				Event::End(TagEnd::TableHead) => table_head = std::mem::take(&mut table_row),
				Event::End(TagEnd::TableRow) => table_rows.push(std::mem::take(&mut table_row)),
				Event::Start(Tag::Strong) => style.bold = true,
				Event::End(TagEnd::Strong) => style.bold = false,
				Event::Start(Tag::Emphasis) => style.italic = true,
				Event::End(TagEnd::Emphasis) => style.italic = false,
				Event::Start(Tag::Strikethrough) => style.strike = true,
				Event::End(TagEnd::Strikethrough) => style.strike = false,
				Event::Start(Tag::Link { dest_url, .. }) => {
					style.link = Some(dest_url.into_string().into())
				},
				Event::End(TagEnd::Link) => style.link = None,
				Event::Text(t) => table_cell.push(Run { text: t.into_string(), style: style.clone() }),
				Event::Code(t) => table_cell
					.push(Run { text: t.into_string(), style: Inline { code: true, ..style.clone() } }),
				Event::SoftBreak | Event::HardBreak => {
					table_cell.push(Run { text: " ".into(), style: style.clone() })
				},
				Event::Html(t) | Event::InlineHtml(t) => {
					// `<br>` in a cell is a line break; other tags show as code.
					let tag = t.trim().to_ascii_lowercase();
					if matches!(tag.as_str(), "<br>" | "<br/>" | "<br />") {
						table_cell.push(Run { text: "\n".into(), style: style.clone() });
					} else {
						table_cell.push(Run {
							text:  t.into_string(),
							style: Inline { code: true, ..style.clone() },
						});
					}
				},
				_ => {},
			}
			continue;
		}
		if let Some(buf) = code.as_mut() {
			match event {
				Event::Text(t) => buf.push_str(&t),
				Event::End(TagEnd::CodeBlock) => {
					blocks.push(Block::Code {
						text: code.take().unwrap_or_default().trim_end().to_owned(),
						lang: code_lang.take(),
					});
				},
				_ => {},
			}
			continue;
		}
		let indent = lists.len().saturating_sub(1);
		match event {
			Event::Start(Tag::Heading { level, .. }) => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
				heading = Some(level);
			},
			Event::Start(Tag::BlockQuote(_)) => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
				quote += 1;
			},
			Event::End(TagEnd::BlockQuote(_)) => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
				quote = quote.saturating_sub(1);
			},
			Event::Start(Tag::CodeBlock(kind)) => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
				code_lang = match kind {
					CodeBlockKind::Fenced(info) => {
						info.split_whitespace().next().map(str::to_ascii_lowercase)
					},
					CodeBlockKind::Indented => None,
				};
				code = Some(String::new());
			},
			Event::Start(Tag::List(start)) => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
				lists.push(start);
			},
			Event::End(TagEnd::List(_)) => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
				lists.pop();
			},
			Event::Start(Tag::Item) => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
				bullet = Some(match lists.last_mut() {
					Some(Some(n)) => {
						let b = format!("{n}.");
						*n += 1;
						b
					},
					_ => "•".to_owned(),
				});
			},
			Event::Start(Tag::Table(aligns)) => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
				in_table = true;
				table_aligns = aligns;
				style = Inline::default();
			},
			Event::End(TagEnd::Paragraph | TagEnd::Heading(_) | TagEnd::Item) => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
			},
			Event::Start(Tag::Strong) => style.bold = true,
			Event::End(TagEnd::Strong) => style.bold = false,
			Event::Start(Tag::Emphasis) => style.italic = true,
			Event::End(TagEnd::Emphasis) => style.italic = false,
			Event::Start(Tag::Strikethrough) => style.strike = true,
			Event::End(TagEnd::Strikethrough) => style.strike = false,
			Event::Start(Tag::Link { dest_url, .. }) => {
				style.link = Some(dest_url.into_string().into())
			},
			Event::End(TagEnd::Link) => style.link = None,
			Event::Text(t) => runs.push(Run { text: t.into_string(), style: style.clone() }),
			Event::Code(t) => {
				runs.push(Run { text: t.into_string(), style: Inline { code: true, ..style.clone() } })
			},
			Event::SoftBreak => runs.push(Run { text: " ".into(), style: style.clone() }),
			Event::HardBreak => runs.push(Run { text: "\n".into(), style: style.clone() }),
			Event::TaskListMarker(done) => {
				runs.push(Run { text: if done { "☑ " } else { "☐ " }.into(), style: style.clone() })
			},
			Event::Rule => {
				flush(&mut runs, &mut blocks, &mut heading, quote, indent, &mut bullet);
				blocks.push(Block::Rule);
			},
			Event::Html(t) | Event::InlineHtml(t) => {
				runs.push(Run { text: t.into_string(), style: Inline { code: true, ..style.clone() } })
			},
			_ => {},
		}
	}
	flush(&mut runs, &mut blocks, &mut heading, quote, 0, &mut bullet);
	blocks
}

fn spawn_block(commands: &mut Commands, parent: Entity, block: Block, theme: &Theme, base: Color) {
	let p = &theme.p;
	match block {
		// ```svg: drawn as a figure, not shown as source.
		Block::Code { text, lang: Some(lang) } if lang == "svg" => {
			crate::figures::spawn_svg(commands, parent, &text, theme)
		},
		Block::Code { text, .. } => {
			let pre = commands
				.spawn((
					Node {
						padding: UiRect::axes(px(10), px(8)),
						border: UiRect::all(px(1)),
						border_radius: theme::radius(8.0),
						margin: UiRect::vertical(px(4)),
						overflow: Overflow::clip_x(),
						..default()
					},
					BackgroundColor(p.bg_inset),
					BorderColor::all(p.hair),
					ChildOf(parent),
				))
				.id();
			commands.spawn((theme.mono_text(text, 13.0, p.md_code_block), ChildOf(pre)));
		},
		Block::Table { aligns, head, rows } => {
			let plain = |cells: &Vec<Vec<Run>>| -> Vec<String> {
				cells
					.iter()
					.map(|c| {
						c.iter()
							.map(|r| r.text.as_str())
							.collect::<String>()
							.trim()
							.to_owned()
					})
					.collect()
			};
			let header = plain(&head);
			let body: Vec<Vec<String>> = rows.iter().map(plain).collect();
			spawn_table(commands, parent, aligns, head, rows, theme, base);
			// The TUI's chart under a numeric table.
			crate::figures::spawn_chart(commands, parent, header, body, theme);
		},
		Block::Rule => {
			commands.spawn((
				Node { height: px(1), margin: UiRect::vertical(px(8)), ..default() },
				BackgroundColor(p.md_hr),
				ChildOf(parent),
			));
		},
		Block::Para { runs, heading, quote, indent, bullet } => {
			let size = match heading {
				Some(HeadingLevel::H1) => 22.0,
				Some(HeadingLevel::H2) => 19.0,
				Some(HeadingLevel::H3) => 17.0,
				Some(_) => 16.0,
				None => theme::BODY,
			};
			let color = if heading.is_some() {
				p.md_heading
			} else if quote {
				p.md_quote
			} else {
				base
			};
			let row = commands
				.spawn((
					Node {
						margin: UiRect {
							left:   px(indent as f32 * 18.0),
							// As the web view: a paragraph is set off by a blank line,
							// list items stay tight, headings sit closer to what
							// follows than to what came before.
							top:    px(match (heading.is_some(), bullet.is_some()) {
								(true, _) => 14.0,
								(false, true) => 2.0,
								(false, false) => 0.0,
							}),
							bottom: px(match (heading.is_some(), bullet.is_some()) {
								(true, _) => 6.0,
								(false, true) => 2.0,
								(false, false) => 12.0,
							}),
							right:  px(0),
						},
						padding: UiRect::left(px(if quote { 10.0 } else { 0.0 })),
						border: UiRect::left(px(if quote { 3.0 } else { 0.0 })),
						column_gap: px(6),
						..default()
					},
					BorderColor::all(p.border_strong),
					ChildOf(parent),
				))
				.id();
			if let Some(bullet) = bullet {
				commands.spawn((theme.text(bullet, size, p.md_list_bullet), ChildOf(row)));
			}
			let mut font = theme.ui(size);
			if heading.is_some() {
				font.weight = FontWeight::BOLD;
			}
			let text = commands
				.spawn((
					Text::default(),
					font,
					TextColor(color),
					Node { flex_shrink: 1.0, ..default() },
					ChildOf(row),
				))
				.id();
			spawn_runs(commands, text, runs, size, heading.is_some(), color, theme);
		},
	}
}

/// Styled spans (bold, italic, code, links, strikethrough) under `text`.
fn spawn_runs(
	commands: &mut Commands,
	text: Entity,
	runs: Vec<Run>,
	size: f32,
	bold: bool,
	color: Color,
	theme: &Theme,
) {
	let p = &theme.p;
	for run in runs {
		let mut font = if run.style.code {
			theme.mono(size - 1.0)
		} else {
			theme.ui(size)
		};
		if run.style.bold || bold {
			font.weight = FontWeight::BOLD;
		}
		if run.style.italic {
			font.style = FontStyle::Italic;
		}
		let color = if run.style.link.is_some() {
			p.link
		} else if run.style.code {
			p.md_code
		} else {
			color
		};
		let mut span =
			commands.spawn((TextSpan::new(run.text), font, TextColor(color), ChildOf(text)));
		if run.style.code {
			span.insert(TextBackgroundColor(p.wash));
		}
		if run.style.strike {
			span.insert(Strikethrough);
		}
		if let Some(url) = &run.style.link {
			span.insert(LinkSpan(url.to_string()));
		}
	}
}

/// A table as a grid: a bordered box, a shaded bold header row, hairlines
/// between rows, cells that wrap and keep their column's alignment.
fn spawn_table(
	commands: &mut Commands,
	parent: Entity,
	aligns: Vec<Alignment>,
	head: Vec<Vec<Run>>,
	rows: Vec<Vec<Vec<Run>>>,
	theme: &Theme,
	base: Color,
) {
	let p = &theme.p;
	let columns = head
		.len()
		.max(rows.iter().map(Vec::len).max().unwrap_or(0))
		.max(1);
	// Columns share the width by how much they hold (longest cell, within
	// bounds), so a long text column gets room and a number column stays narrow.
	let cell_len = |cells: &[Vec<Run>], column: usize| -> usize {
		cells
			.get(column)
			.map_or(0, |runs| runs.iter().map(|r| r.text.chars().count()).sum())
	};
	let weights: Vec<f32> = (0..columns)
		.map(|column| {
			let longest = std::iter::once(&head)
				.chain(rows.iter())
				.map(|cells| cell_len(cells, column))
				.max()
				.unwrap_or(0);
			(longest as f32).clamp(4.0, 48.0)
		})
		.collect();
	// Each column is at least as wide as its longest word (bold header words
	// included), up to a cap; longer tokens break instead of overlapping.
	let longest_word = |cells: &[Vec<Run>], column: usize| -> usize {
		cells.get(column).map_or(0, |runs| {
			let text: String = runs.iter().map(|r| r.text.as_str()).collect();
			text
				.split_whitespace()
				.map(|w| w.chars().count())
				.max()
				.unwrap_or(0)
		})
	};
	let minimums: Vec<f32> = (0..columns)
		.map(|column| {
			let header = longest_word(&head, column) as f32 * 9.0;
			let body = rows
				.iter()
				.map(|cells| longest_word(cells, column))
				.max()
				.unwrap_or(0)
				// Body words past this break across lines, so a long URL does
				// not widen its column past the pane.
				.min(8) as f32
				* 8.2;
			(header.max(body) + 22.0).min(160.0)
		})
		.collect();
	let frame = commands
		.spawn((
			Node {
				margin: UiRect::vertical(px(6)),
				border: UiRect::all(px(1)),
				border_radius: theme::radius(8.0),
				overflow: Overflow::clip(),
				..default()
			},
			BorderColor::all(p.hair),
			crate::script::TestId("md-table"),
			ChildOf(parent),
		))
		.id();
	let grid = commands
		.spawn((
			Node {
				display: Display::Grid,
				width: percent(100),
				grid_template_columns: weights
					.iter()
					.zip(&minimums)
					.map(|(w, min)| {
						GridTrack::minmax(
							MinTrackSizingFunction::Px(*min),
							MaxTrackSizingFunction::Fraction(*w),
						)
					})
					.collect(),
				..default()
			},
			ChildOf(frame),
		))
		.id();
	let body_rows = rows.len();
	let all = std::iter::once((true, head)).chain(rows.into_iter().map(|r| (false, r)));
	for (index, (header, mut cells)) in all.enumerate() {
		cells.resize_with(columns, Vec::new);
		let last = index == body_rows;
		for (column, runs) in cells.into_iter().enumerate() {
			let justify = match aligns.get(column) {
				Some(Alignment::Center) => Justify::Center,
				Some(Alignment::Right) => Justify::Right,
				_ => Justify::Left,
			};
			let cell = commands
				.spawn((
					Node {
						padding: UiRect::axes(px(10), px(6)),
						border: UiRect {
							bottom: px(if last { 0.0 } else { 1.0 }),
							left: px(if column == 0 { 0.0 } else { 1.0 }),
							..default()
						},
						align_items: AlignItems::FlexStart,
						min_width: px(0),
						overflow: Overflow::clip(),
						..default()
					},
					BackgroundColor(if header { p.wash } else { Color::NONE }),
					BorderColor::all(p.hair),
					ChildOf(grid),
				))
				.id();
			let size = theme::BODY - 1.0;
			let mut font = theme.ui(size);
			if header {
				font.weight = FontWeight::BOLD;
			}
			let text = commands
				.spawn((
					Text::default(),
					font,
					TextColor(if header { p.fg } else { base }),
					// Fills the cell (wrapping only when the column is full);
					// the column's alignment is the text's.
					TextLayout { justify, linebreak: LineBreak::WordOrCharacter },
					Node { flex_grow: 1.0, flex_basis: px(0), min_width: px(0), ..default() },
					ChildOf(cell),
				))
				.id();
			spawn_runs(commands, text, runs, size, header, if header { p.fg } else { base }, theme);
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_structure() {
		let blocks = parse(
			"# Title\n\nSome **bold** and `code`.\n\n- a\n- b\n\n```rust\nfn x() {}\n```\n\n| a | b \
			 |\n|---|---|\n| 1 | 2 |\n",
		);
		assert!(matches!(&blocks[0], Block::Para { heading: Some(HeadingLevel::H1), .. }));
		let bullets = blocks
			.iter()
			.filter(|b| matches!(b, Block::Para { bullet: Some(_), .. }))
			.count();
		assert_eq!(bullets, 2);
		let codes: Vec<_> = blocks
			.iter()
			.filter_map(|b| {
				if let Block::Code { text, .. } = b {
					Some(text.clone())
				} else {
					None
				}
			})
			.collect();
		assert_eq!(codes, vec!["fn x() {}".to_owned()]);
		let table = blocks.iter().find_map(|b| match b {
			Block::Table { head, rows, .. } => Some((head, rows)),
			_ => None,
		});
		let (head, rows) = table.expect("a table block");
		assert_eq!(head.len(), 2);
		assert_eq!(head[0][0].text, "a");
		assert_eq!(rows.len(), 1);
		assert_eq!(rows[0][1][0].text, "2");
		// Cells keep inline styling.
		let styled = parse("| x |\n|---|\n| **b** `c` |\n");
		let Block::Table { rows, .. } = &styled[0] else {
			panic!("table")
		};
		assert!(rows[0][0].iter().any(|r| r.style.bold && r.text == "b"));
		assert!(rows[0][0].iter().any(|r| r.style.code && r.text == "c"));
	}
}
