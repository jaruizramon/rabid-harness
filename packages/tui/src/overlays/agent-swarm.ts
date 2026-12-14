/**
 * Swarm view of the Agent Hub (`Alt+A` inside the hub, or `/swarm`).
 *
 * Every pane is on screen at once: the main session as the orchestrator pane
 * on top, then one pane per subagent (and per `/swarm` worker that has not
 * started yet), each with its own input, plus a global input that messages
 * every worker. Panes hang off one spine of wires. While an agent runs, current
 * flows along its wire toward the orchestrator; a sent message travels as a
 * pulse from the orchestrator down to the panes it was sent to.
 */
import type { AgentMessage } from "@rabid/agent-core";
import { formatDuration, formatNumber } from "@rabid/utils";
import { formatKeyHint, formatKeyHints } from "../app-keybindings";
import { bottomBorder, divider, row, topBorder } from "../chrome/overlay-box";
import { Input } from "../components/input";
import { matchesKey } from "../keys";
import { parseSgrMouse } from "../mouse";
import { type ThemeColor, theme } from "../theme/theme";
import type { Component } from "../tui";
import { truncateToWidth, visibleWidth } from "../utils";
import { statusGlyph, taskSummary } from "./agent-hub-renderer";
import { type AgentHubRegistry, type AgentRecordLike, type AgentStatus, MAIN_AGENT_ID } from "./agent-hub-types";
import { sanitizeDisplaySingleLine } from "./extensions/display-text";
import type { ObservableSession, SessionObserverRegistry } from "./session-observer-registry";

/** The main session's state as the orchestrator pane shows it. */
export interface SwarmOrchestratorSnapshot {
	/** Model as `provider/id`, when one is selected. */
	model?: string;
	running: boolean;
	messages: readonly AgentMessage[];
	/** Input + output tokens spent by the session so far. */
	tokens: number;
}

/** A `/swarm` worker: its pane exists before the agent does. */
export interface SwarmWorkerSlot {
	readonly id: string;
	/** Model selector picked with `/worker-model`; absent = the task agent's default. */
	readonly model?: string;
	/** `pending` until the first message, `spawning` while that first turn starts, then `spawned`. */
	readonly state: "pending" | "spawning" | "spawned";
	/** Why the last spawn attempt failed. */
	readonly error?: string;
}

/** Session-side operations behind the swarm view; absent for collab guests. */
export interface SwarmHost {
	orchestrator(): SwarmOrchestratorSnapshot;
	/** `/swarm` workers in creation order. */
	workers(): readonly SwarmWorkerSlot[];
	onChange(listener: () => void): () => void;
	/** Prompt the main session (steers a running turn). */
	sendOrchestrator(text: string): Promise<void>;
	/** Message a `/swarm` worker that is not live yet: the first message starts it. */
	sendWorker(id: string, text: string): Promise<void>;
	/**
	 * `/worker-model [selector]` for these panes ({@link MAIN_AGENT_ID} = the orchestrator):
	 * applies `selector` directly, or opens the model picker when it is absent.
	 * `report` receives the outcome once a model is applied or rejected.
	 */
	pickModel(ids: readonly string[], selector: string | undefined, report: (text: string, ok: boolean) => void): void;
}

export interface AgentSwarmViewDeps {
	registry: AgentHubRegistry;
	observers: SessionObserverRegistry;
	host?: SwarmHost;
	/** Steer a running agent, prompt an idle one, revive a parked one. */
	sendAgent(id: string, text: string): Promise<void>;
	/** Open the agent's transcript (Enter on an empty pane input). */
	openAgent(id: string): void;
	requestRender(): void;
	/** Esc with an empty input. */
	close(): void;
	/** Screen rows of the terminal; the view fills them. */
	terminalRows(): number;
}

type PaneKind = "orchestrator" | "agent" | "pending";

interface Pane {
	id: string;
	kind: PaneKind;
	depth: number;
	status: AgentStatus | "pending";
	ref?: AgentRecordLike;
	observed?: ObservableSession;
	slot?: SwarmWorkerSlot;
	x: number;
	y: number;
	w: number;
	h: number;
	/** Canvas line where the pane's wire enters it. */
	stubY: number;
	/** Wire distance from the root to the pane's border connector. */
	arrival: number;
}

interface WireCell {
	glyph: string;
	/** Cells from the root along the wire. */
	d: number;
	/** Panes whose path to the root runs through this cell. */
	owners: readonly string[];
}

interface Pulse {
	at: number;
	/** Recipients; `undefined` = every worker. */
	targets: ReadonlySet<string> | undefined;
	/** The orchestrator pane flashes instead of a wire pulse. */
	orchestrator?: boolean;
}

interface Notice {
	text: string;
	tone: ThemeColor;
}

/** Chrome lines around the canvas: top, header, divider | divider, global input, footer, bottom. */
const CHROME_LINES = 7;
/** Canvas starts below the top border, header and divider. */
const BODY_TOP = 3;
/** Two columns of panes from this inner width. */
const TWO_COLUMN_MIN_WIDTH = 70;
const FRAME_MS = 80;
const PULSE_CELL_MS = 20;
const PULSE_TRAIL = 4;
const ARRIVAL_FLASH_MS = 500;
/** One lit wire cell in this many; the lit cells march toward the orchestrator. */
const CURRENT_SPACING = 4;
const MAX_TAIL_ROWS = 6;
const TOOL_ARG_KEYS = ["path", "command", "pattern", "query", "url", "code", "content"] as const;
const PANE_COMMAND = "/worker-model";

/** Thick variants of the wire glyphs: a lit wire is the same shape, drawn heavy. */
const HEAVY: Readonly<Record<string, string>> = {
	"│": "┃",
	"─": "━",
	"┼": "╋",
	"┴": "┻",
	"┤": "┫",
	"├": "┣",
	"╯": "┛",
	"╰": "┗",
	"╭": "┏",
	"┬": "┯",
	"◆": "◆",
};
/** Border connectors stay light on the box side and turn heavy on the wire side. */
const HEAVY_CONNECTOR: Readonly<Record<string, string>> = { "├": "┝", "┤": "┥", "┬": "┯" };

function oneLine(text: string): string {
	return sanitizeDisplaySingleLine(text.trim().split("\n", 1)[0] ?? "");
}

function shortModel(model: string | undefined): string | undefined {
	return model?.split("/").at(-1);
}

function toolArgPreview(args: Record<string, unknown>): string {
	for (const key of TOOL_ARG_KEYS) {
		const value = args[key];
		if (typeof value === "string" && value.trim()) return oneLine(value);
	}
	for (const value of Object.values(args)) {
		if (typeof value === "string" && value.trim()) return oneLine(value);
	}
	return "";
}

function toolLine(name: string, args: string): string {
	return `${theme.fg("accent", "•")} ${theme.bold(name)}${args ? ` ${theme.fg("dim", args)}` : ""}`;
}

/**
 * The newest `max` transcript lines of a session, oldest first: user messages,
 * assistant text, tool calls and the first line of each tool result.
 */
export function swarmTailLines(messages: readonly AgentMessage[], max: number): string[] {
	const newestFirst: string[] = [];
	for (let i = messages.length - 1; i >= 0 && newestFirst.length < max; i--) {
		const message = messages[i]!;
		if (!("role" in message)) continue;
		if (message.role === "user") {
			if (message.synthetic) continue;
			const text =
				typeof message.content === "string"
					? message.content
					: message.content.map(part => (part.type === "text" ? part.text : "")).join(" ");
			if (text.trim()) newestFirst.push(theme.fg("muted", `> ${oneLine(text)}`));
		} else if (message.role === "assistant") {
			for (let p = message.content.length - 1; p >= 0 && newestFirst.length < max; p--) {
				const part = message.content[p]!;
				if (part.type === "toolCall") {
					newestFirst.push(toolLine(part.name, toolArgPreview(part.arguments)));
				} else if (part.type === "text") {
					const lines = part.text.split("\n").filter(line => line.trim());
					for (let l = lines.length - 1; l >= 0 && newestFirst.length < max; l--) {
						newestFirst.push(sanitizeDisplaySingleLine(lines[l]!.trim()));
					}
				}
			}
		} else if (message.role === "toolResult") {
			const text = message.content.map(part => (part.type === "text" ? part.text : "")).join("\n");
			const first = oneLine(text);
			if (first) newestFirst.push(theme.fg(message.isError ? "error" : "dim", `  ⎿ ${first}`));
		}
	}
	return newestFirst.reverse();
}

export class AgentSwarmView implements Component {
	readonly #deps: AgentSwarmViewDeps;
	readonly #inputs = new Map<string, Input>();
	readonly #global = new Input();
	/** Pane id, or `undefined` for the global input. */
	#focus: string | undefined;
	#panes: Pane[] = [];
	#wires = new Map<number, WireCell>();
	#canvasWidth = 0;
	#scrollTop = 0;
	/** Keep the focused pane in view until the user scrolls by hand. */
	#followFocus = true;
	#pulses: Pulse[] = [];
	#errors = new Map<string, string>();
	#notice: Notice | undefined;
	#timer: NodeJS.Timeout | undefined;
	#unsubscribeHost: (() => void) | undefined;

	constructor(deps: AgentSwarmViewDeps) {
		this.#deps = deps;
		this.#global.prompt = "";
		this.#focus = deps.host ? MAIN_AGENT_ID : undefined;
	}

	/** Start or stop the animation clock and host subscription with the view's visibility. */
	setActive(active: boolean): void {
		if (active === (this.#timer !== undefined)) return;
		if (active) {
			this.#unsubscribeHost = this.#deps.host?.onChange(() => this.#deps.requestRender());
			this.#timer = setInterval(() => {
				if (this.#animating(Date.now())) this.#deps.requestRender();
			}, FRAME_MS);
			this.#timer.unref?.();
			return;
		}
		clearInterval(this.#timer);
		this.#timer = undefined;
		this.#unsubscribeHost?.();
		this.#unsubscribeHost = undefined;
	}

	dispose(): void {
		this.setActive(false);
	}

	/** Focus a pane (a `/swarm` deep link focuses the first worker). */
	focusPane(id: string | undefined): void {
		this.#focus = id;
		this.#followFocus = true;
	}

	// ========================================================================
	// Model
	// ========================================================================

	#collectPanes(): Pane[] {
		const { registry, observers, host } = this.#deps;
		const panes: Pane[] = [];
		const blank = { x: 0, y: 0, w: 0, h: 0, stubY: 0, arrival: 0 };
		if (host) panes.push({ id: MAIN_AGENT_ID, kind: "orchestrator", depth: 0, status: "idle", ...blank });
		const refs = registry
			.list()
			.filter(ref => ref.id !== MAIN_AGENT_ID && ref.kind !== "advisor" && ref.status !== "aborted");
		const byId = new Map(refs.map(ref => [ref.id, ref]));
		const children = new Map<string, AgentRecordLike[]>();
		const roots: AgentRecordLike[] = [];
		for (const ref of refs) {
			const parent = ref.parentId && byId.has(ref.parentId) ? ref.parentId : undefined;
			if (!parent) roots.push(ref);
			else children.set(parent, [...(children.get(parent) ?? []), ref]);
		}
		const byAge = (a: AgentRecordLike, b: AgentRecordLike) => a.createdAt - b.createdAt || a.id.localeCompare(b.id);
		roots.sort(byAge);
		// `/swarm` workers keep their creation order whether or not they started.
		const slots = host?.workers() ?? [];
		const slotIndex = new Map(slots.map((slot, index) => [slot.id, index]));
		const rootOrder: Array<{ slot?: SwarmWorkerSlot; ref?: AgentRecordLike }> = [];
		for (const slot of slots) {
			const ref = byId.get(slot.id);
			if (ref && !roots.includes(ref)) continue;
			if (ref || slot.state !== "spawned") rootOrder.push({ slot, ref });
		}
		for (const ref of roots) if (!slotIndex.has(ref.id)) rootOrder.push({ ref });

		const visit = (ref: AgentRecordLike, depth: number, slot?: SwarmWorkerSlot) => {
			panes.push({
				id: ref.id,
				kind: "agent",
				depth,
				status: ref.status,
				ref,
				observed: observers.getSession(ref.id),
				slot,
				...blank,
			});
			for (const child of (children.get(ref.id) ?? []).sort(byAge)) visit(child, depth + 1);
		};
		for (const entry of rootOrder) {
			if (entry.ref) visit(entry.ref, 1, entry.slot);
			else if (entry.slot)
				panes.push({ id: entry.slot.id, kind: "pending", depth: 1, status: "pending", slot: entry.slot, ...blank });
		}
		if (host) panes[0]!.status = host.orchestrator().running ? "running" : "idle";
		return panes;
	}

	#workerPanes(): Pane[] {
		return this.#panes.filter(pane => pane.kind !== "orchestrator");
	}

	#input(id: string): Input {
		let input = this.#inputs.get(id);
		if (!input) {
			input = new Input();
			input.prompt = theme.fg("dim", "> ");
			this.#inputs.set(id, input);
		}
		return input;
	}

	// ========================================================================
	// Layout
	// ========================================================================

	/** Place panes and wires on the canvas; returns its height. */
	#layout(width: number, height: number): number {
		const panes = this.#panes;
		const wires = new Map<number, WireCell>();
		this.#wires = wires;
		this.#canvasWidth = width;
		const orchestrator = panes[0]?.kind === "orchestrator" ? panes[0] : undefined;
		const workers = this.#workerPanes();
		const twoColumns = width >= TWO_COLUMN_MIN_WIDTH && workers.length > 1;
		const tiers: Pane[][] = [];
		for (const pane of workers) {
			const tier = Math.min(pane.depth, 2) - 1;
			(tiers[tier] ??= []).push(pane);
		}
		const rowsByTier = tiers.filter(Boolean).map(tier => Math.ceil(tier.length / (twoColumns ? 2 : 1)));
		const gridRows = rowsByTier.reduce((sum, rows) => sum + rows, 0);
		const tierGaps = rowsByTier.length;

		// The tallest panes that still fit; one transcript row is the floor.
		let tail = 1;
		for (let rows = MAX_TAIL_ROWS; rows >= 1; rows--) {
			const head = orchestrator ? 4 + rows + 1 : 1;
			if (head + tierGaps + gridRows * (4 + rows) <= height) {
				tail = rows;
				break;
			}
		}
		const headHeight = orchestrator ? 4 + tail + 1 : 1;
		const paneHeight = 4 + tail;

		const leftWidth = twoColumns ? Math.floor((width - 3) / 2) : width - 2;
		const spineX = twoColumns ? leftWidth + 1 : 0;
		const rightX = leftWidth + 3;
		const set = (x: number, y: number, glyph: string, d: number, owners: readonly string[]) => {
			wires.set(y * width + x, { glyph, d, owners });
		};
		const workerIds = workers.map(pane => pane.id);

		// Root: the orchestrator's connector, or a bare source glyph without one.
		let spineTop: number;
		let spineBase: number;
		if (orchestrator) {
			Object.assign(orchestrator, {
				x: twoColumns ? 0 : 2,
				y: 0,
				w: twoColumns ? width : width - 2,
				h: headHeight,
				stubY: 1,
				arrival: 0,
			});
			if (workers.length === 0) return headHeight;
			if (twoColumns) {
				set(spineX, headHeight - 1, "┬", 0, workerIds);
				spineTop = headHeight;
				spineBase = headHeight - 1;
			} else {
				set(2, 1, "┤", 0, workerIds);
				set(1, 1, "─", 1, workerIds);
				set(0, 1, "╭", 2, workerIds);
				spineTop = 2;
				spineBase = -1;
			}
		} else {
			if (workers.length === 0) return 0;
			set(spineX, 0, "◆", 0, workerIds);
			spineTop = 1;
			spineBase = 0;
		}

		let y = headHeight;
		let lastStub = spineTop;
		for (const tier of tiers) {
			if (!tier) continue;
			y += 1;
			for (let index = 0; index < tier.length; index++) {
				const pane = tier[index]!;
				const right = twoColumns && index % 2 === 1;
				if (index > 0 && !right) y += paneHeight;
				Object.assign(pane, {
					x: right ? rightX : twoColumns ? 0 : 2,
					y,
					w: right ? width - rightX : leftWidth,
					h: paneHeight,
					stubY: y + 1,
				});
				lastStub = pane.stubY;
			}
			y += paneHeight;
		}

		// Spine: owners are the panes that hang off it at or below each line.
		for (let line = spineTop; line <= lastStub; line++) {
			const below = workers.filter(pane => pane.stubY >= line).map(pane => pane.id);
			const left = workers.find(pane => pane.stubY === line && pane.x < spineX + 1 && twoColumns);
			const rightPane = workers.find(pane => pane.stubY === line && (pane.x > spineX || !twoColumns));
			const continues = line < lastStub;
			let glyph = "│";
			if (left && rightPane) glyph = continues ? "┼" : "┴";
			else if (left) glyph = continues ? "┤" : "╯";
			else if (rightPane) glyph = continues ? "├" : "╰";
			const d = line - spineBase;
			set(spineX, line, glyph, d, below);
			if (left) {
				set(spineX - 1, line, "─", d + 1, [left.id]);
				set(spineX - 2, line, "├", d + 2, [left.id]);
				left.arrival = d + 2;
			}
			if (rightPane) {
				set(spineX + 1, line, "─", d + 1, [rightPane.id]);
				set(spineX + 2, line, "┤", d + 2, [rightPane.id]);
				rightPane.arrival = d + 2;
			}
		}
		return y;
	}

	// ========================================================================
	// Animation
	// ========================================================================

	#maxWire(): number {
		let max = 0;
		for (const cell of this.#wires.values()) max = Math.max(max, cell.d);
		return max;
	}

	#animating(now: number): boolean {
		this.#prunePulses(now);
		if (this.#pulses.length > 0) return true;
		return this.#panes.some(pane => pane.status === "running");
	}

	#prunePulses(now: number): void {
		const span = (this.#maxWire() + PULSE_TRAIL) * PULSE_CELL_MS + ARRIVAL_FLASH_MS;
		this.#pulses = this.#pulses.filter(pulse => now - pulse.at <= span);
	}

	#wireGlyph(cell: WireCell, now: number, connector: boolean): string {
		const front = (pulse: Pulse) => (now - pulse.at) / PULSE_CELL_MS;
		const pulsed = this.#pulses.some(pulse => {
			if (pulse.orchestrator) return false;
			const f = front(pulse);
			if (cell.d > f || cell.d < f - PULSE_TRAIL) return false;
			return !pulse.targets || cell.owners.some(owner => pulse.targets!.has(owner));
		});
		const heavy = (connector ? HEAVY_CONNECTOR[cell.glyph] : undefined) ?? HEAVY[cell.glyph] ?? cell.glyph;
		if (pulsed) return theme.fg("success", heavy);
		const owners = this.#panes.filter(pane => cell.owners.includes(pane.id));
		const tick = Math.floor(now / FRAME_MS);
		const flowing = owners.some(pane => pane.status === "running");
		if (flowing && (cell.d + tick) % CURRENT_SPACING === 0) return theme.fg("accent", heavy);
		const live = owners.some(pane => pane.status === "running" || pane.status === "idle");
		return theme.fg(flowing ? "borderAccent" : live ? "border" : "borderMuted", cell.glyph);
	}

	#borderColor(pane: Pane, now: number): ThemeColor {
		const arrived = this.#pulses.some(pulse => {
			if (pulse.orchestrator) return pane.kind === "orchestrator" && now - pulse.at <= ARRIVAL_FLASH_MS;
			if (pulse.targets && !pulse.targets.has(pane.id)) return false;
			if (pane.kind === "orchestrator") return false;
			const reached = pulse.at + pane.arrival * PULSE_CELL_MS;
			return now >= reached && now - reached <= ARRIVAL_FLASH_MS;
		});
		if (arrived) return "success";
		if (this.#focus === pane.id) return "borderAccent";
		return pane.status === "parked" || pane.status === "pending" ? "borderMuted" : "border";
	}

	// ========================================================================
	// Render
	// ========================================================================

	render(width: number): string[] {
		const now = Date.now();
		this.#prunePulses(now);
		this.#panes = this.#collectPanes();
		if (this.#focus !== undefined && !this.#panes.some(pane => pane.id === this.#focus)) {
			this.#focus = this.#panes[0]?.id;
		}
		const innerWidth = Math.max(1, width - 4);
		const bodyHeight = Math.max(1, this.#deps.terminalRows() - CHROME_LINES);
		const canvasHeight = this.#layout(innerWidth, bodyHeight);

		const focused = this.#panes.find(pane => pane.id === this.#focus);
		if (this.#followFocus && focused) {
			if (focused.y < this.#scrollTop) this.#scrollTop = focused.y;
			if (focused.y + focused.h > this.#scrollTop + bodyHeight) this.#scrollTop = focused.y + focused.h - bodyHeight;
		}
		this.#scrollTop = Math.max(0, Math.min(this.#scrollTop, canvasHeight - bodyHeight));

		const paneLines = new Map<Pane, string[]>();
		for (const pane of this.#panes) {
			if (pane.y + pane.h <= this.#scrollTop || pane.y >= this.#scrollTop + bodyHeight) continue;
			paneLines.set(pane, this.#renderPane(pane, now));
		}
		const body: string[] = [];
		for (let line = this.#scrollTop; line < this.#scrollTop + bodyHeight; line++) {
			body.push(row(this.#canvasLine(line, innerWidth, paneLines, now), width));
		}
		if (this.#panes.length === 0) {
			body[0] = row(theme.fg("dim", "No subagents yet. Run /swarm to create workers."), width);
		} else if (this.#workerPanes().length === 0) {
			const at = Math.min(body.length - 1, (this.#panes[0]?.h ?? 0) + 1 - this.#scrollTop);
			if (at >= 0) {
				body[at] = row(
					theme.fg("dim", "No workers yet. Run /swarm to create them, or let the orchestrator spawn subagents."),
					width,
				);
			}
		}

		const header = this.#header();
		return [
			topBorder(width, "Agent Hub · Swarm"),
			row(truncateToWidth(header, innerWidth), width),
			divider(width),
			...body,
			divider(width),
			row(this.#globalLine(innerWidth), width),
			row(truncateToWidth(this.#footer(), innerWidth), width),
			bottomBorder(width),
		];
	}

	#header(): string {
		const active = (label: string) => theme.bg("selectedBg", theme.bold(theme.fg("accent", ` ${label} `)));
		const workers = this.#workerPanes();
		const counts = new Map<string, number>();
		let tokens = 0;
		for (const pane of workers) {
			counts.set(pane.status, (counts.get(pane.status) ?? 0) + 1);
			tokens += pane.observed?.progress?.tokens ?? 0;
		}
		const host = this.#deps.host;
		if (host) tokens += host.orchestrator().tokens;
		const leads = workers.filter(pane => pane.depth === 1).length;
		const nested = workers.length - leads;
		const shape = [
			host ? "orchestrator" : undefined,
			`${leads} worker${leads === 1 ? "" : "s"}`,
			nested > 0 ? `${nested} nested` : undefined,
		]
			.filter(Boolean)
			.join(" + ");
		const statusParts = (["running", "idle", "parked", "pending"] as const)
			.filter(status => counts.get(status))
			.map(status => `${counts.get(status)} ${status === "pending" ? "new" : status}`);
		const dot = theme.fg("dim", theme.sep.dot);
		return [
			`${theme.fg("muted", " List ")}${theme.fg("dim", "/")}${active("Swarm")}`,
			theme.fg("muted", shape),
			...statusParts.map(part => theme.fg("dim", part)),
			tokens > 0 ? theme.fg("dim", `↓ ${formatNumber(tokens)} tokens`) : undefined,
		]
			.filter(Boolean)
			.join(dot);
	}

	#globalLine(width: number): string {
		const recipients = this.#workerPanes().length;
		const focused = this.#focus === undefined;
		const label = `◆ All workers (${recipients}) › `;
		this.#global.focused = focused;
		const prompt = theme.fg(focused ? "accent" : "muted", focused ? theme.bold(label) : label);
		const field = this.#global.render(Math.max(1, width - visibleWidth(label)))[0] ?? "";
		return truncateToWidth(prompt + field, width);
	}

	#footer(): string {
		const notice = this.#notice ? `${theme.fg(this.#notice.tone, this.#notice.text)}  ` : "";
		const hints = [
			`${formatKeyHints(["tab", "shift+tab"])}:pane`,
			`${formatKeyHints(["up", "down"])}:move`,
			`${formatKeyHint("enter")}:send`,
			`${PANE_COMMAND}:model`,
			`${formatKeyHints(["pageUp", "pageDown"])}:scroll`,
			`${formatKeyHint("alt+a")}:list`,
			`${formatKeyHint("escape")}:close`,
		].join("  ");
		return notice + theme.fg("dim", hints);
	}

	/** One canvas line: wire cells between the pane segments that cross it. */
	#canvasLine(line: number, width: number, paneLines: ReadonlyMap<Pane, string[]>, now: number): string {
		const segments = [...paneLines.entries()]
			.filter(([pane]) => line >= pane.y && line < pane.y + pane.h)
			.sort(([a], [b]) => a.x - b.x);
		let out = "";
		let x = 0;
		const fill = (end: number) => {
			for (; x < end; x++) {
				const cell = this.#wires.get(line * this.#canvasWidth + x);
				out += cell ? this.#wireGlyph(cell, now, false) : " ";
			}
		};
		for (const [pane, lines] of segments) {
			fill(pane.x);
			out += lines[line - pane.y] ?? "";
			x = pane.x + pane.w;
		}
		fill(width);
		return out;
	}

	#renderPane(pane: Pane, now: number): string[] {
		const color = this.#borderColor(pane, now);
		const border = (glyph: string) => theme.fg(color, glyph);
		const at = (x: number, y: number, fallback: string) => {
			const cell = this.#wires.get(y * this.#canvasWidth + x);
			return cell ? this.#wireGlyph(cell, now, true) : border(fallback);
		};
		const inner = Math.max(1, pane.w - 4);
		const top = pane.y;
		const bottom = pane.y + pane.h - 1;
		const right = pane.x + pane.w - 1;

		const title = this.#title(pane);
		const label = this.#label(pane, now);
		const fillWidth = Math.max(1, pane.w - 5 - visibleWidth(title) - (label ? visibleWidth(label) + 2 : 0));
		const titleLine = truncateToWidth(
			`${border("╭─ ")}${title} ${border("─".repeat(fillWidth))}${label ? ` ${label} ` : ""}`,
			pane.w - 1,
			undefined,
			true,
		);
		const lines = [titleLine + border("╮")];

		const tailRows = pane.h - 4;
		const tail = this.#tail(pane, tailRows);
		const body = [...Array.from({ length: tailRows - tail.length }, () => ""), ...tail, this.#statusLine(pane, now)];
		const input = this.#input(pane.id);
		input.focused = this.#focus === pane.id;
		body.push(input.render(inner)[0] ?? "");
		for (let i = 0; i < body.length; i++) {
			const y = top + 1 + i;
			lines.push(`${at(pane.x, y, "│")} ${truncateToWidth(body[i]!, inner, undefined, true)} ${at(right, y, "│")}`);
		}
		let bottomLine = "";
		for (let x = pane.x; x <= right; x++) {
			bottomLine += at(x, bottom, x === pane.x ? "╰" : x === right ? "╯" : "─");
		}
		lines.push(bottomLine);
		return lines;
	}

	#title(pane: Pane): string {
		if (pane.kind === "orchestrator") {
			return `${theme.fg("accent", "◆")} ${theme.bold(MAIN_AGENT_ID)} ${theme.fg("muted", "· orchestrator")}`;
		}
		const glyph = pane.kind === "pending" ? theme.fg("muted", "○") : statusGlyph(pane.status as AgentStatus);
		const name = pane.depth === 1 ? theme.bold(pane.id) : pane.id;
		return `${glyph} ${pane.depth === 1 && pane.ref && this.#hasChildren(pane) ? theme.fg("warning", name) : name}`;
	}

	#hasChildren(pane: Pane): boolean {
		return this.#panes.some(other => other.ref?.parentId === pane.id);
	}

	/** Model and elapsed time, right-aligned in the title rule. */
	#label(pane: Pane, now: number): string {
		let model: string | undefined;
		let elapsed: number | undefined;
		if (pane.kind === "orchestrator") {
			model = this.#deps.host?.orchestrator().model;
		} else if (pane.kind === "pending") {
			model = pane.slot?.model ?? "task default";
		} else {
			const progress = pane.observed?.progress;
			model = progress?.resolvedModel ?? pane.ref?.history?.resolvedModel ?? pane.slot?.model;
			if (progress?.durationMs) {
				const live = pane.status === "running" && pane.observed?.progressAt ? now - pane.observed.progressAt : 0;
				elapsed = progress.durationMs + live;
			}
		}
		const parts = [shortModel(model), elapsed ? `⏱ ${formatDuration(elapsed)}` : undefined].filter(Boolean);
		return parts.length > 0 ? theme.fg("muted", parts.join(" · ")) : "";
	}

	#tail(pane: Pane, rows: number): string[] {
		if (rows <= 0) return [];
		if (pane.kind === "orchestrator") return swarmTailLines(this.#deps.host?.orchestrator().messages ?? [], rows);
		if (pane.kind === "pending") {
			return [
				theme.fg("dim", "Not started. Its first message starts it;"),
				theme.fg("dim", `${PANE_COMMAND} picks its model first.`),
			].slice(-rows);
		}
		const messages = pane.ref?.session?.agent?.state.messages;
		if (messages && messages.length > 0) return swarmTailLines(messages, rows);
		const progress = pane.observed?.progress;
		if (progress) {
			const lines = progress.recentTools.map(tool => toolLine(tool.tool, oneLine(tool.args)));
			if (progress.currentTool) lines.push(toolLine(progress.currentTool, oneLine(progress.currentToolArgs ?? "")));
			if (lines.length > 0) return lines.slice(-rows);
		}
		const task = pane.observed?.description ?? progress?.task ?? pane.ref?.activity;
		return task ? [theme.fg("dim", taskSummary(task))] : [];
	}

	#statusLine(pane: Pane, now: number): string {
		const error = this.#errors.get(pane.id) ?? pane.slot?.error;
		if (error) return theme.fg("error", `✗ ${oneLine(error)}`);
		if (pane.kind === "orchestrator") {
			const snapshot = this.#deps.host?.orchestrator();
			if (!snapshot?.running) return theme.fg("dim", "Idle · waiting for you");
			return theme.fg("accent", `● Orchestrating… (↓ ${formatNumber(snapshot.tokens)} tokens)`);
		}
		if (pane.kind === "pending") {
			return pane.slot?.state === "spawning"
				? theme.fg("accent", "● Starting…")
				: theme.fg("dim", "○ Waiting for its first message");
		}
		const progress = pane.observed?.progress;
		switch (pane.status) {
			case "running": {
				const intent = progress?.currentToolIntent ?? progress?.lastIntent ?? "Working";
				const facts = [
					progress?.durationMs
						? formatDuration(
								progress.durationMs + (pane.observed?.progressAt ? now - pane.observed.progressAt : 0),
							)
						: undefined,
					progress?.tokens ? `↓ ${formatNumber(progress.tokens)} tokens` : undefined,
				].filter(Boolean);
				return theme.fg("accent", `● ${oneLine(intent)}…${facts.length > 0 ? ` (${facts.join(" · ")})` : ""}`);
			}
			case "idle":
				return theme.fg("success", "◦ Idle · message it to continue");
			case "parked":
				return theme.fg("muted", "◦ Parked · a message wakes it");
			default:
				return "";
		}
	}

	// ========================================================================
	// Input
	// ========================================================================

	handleInput(data: string): void {
		if (data.startsWith("\x1b[<")) {
			this.#handleMouse(data);
			return;
		}
		const input = this.#focus === undefined ? this.#global : this.#input(this.#focus);
		if (matchesKey(data, "escape")) {
			if (input.getValue()) input.setValue("");
			else this.#deps.close();
		} else if (matchesKey(data, "shift+tab")) {
			this.#cycleFocus(-1);
		} else if (matchesKey(data, "tab") || data === "\t") {
			this.#cycleFocus(1);
		} else if (matchesKey(data, "up")) {
			this.#moveVertical(-1);
		} else if (matchesKey(data, "down")) {
			this.#moveVertical(1);
		} else if ((matchesKey(data, "left") || matchesKey(data, "right")) && !input.getValue()) {
			this.#moveHorizontal(matchesKey(data, "left") ? -1 : 1);
		} else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
			const page = Math.max(1, Math.floor((this.#deps.terminalRows() - CHROME_LINES) / 2));
			this.#scroll(matchesKey(data, "pageUp") ? -page : page);
		} else if (matchesKey(data, "enter") || data === "\r" || data === "\n") {
			const text = input.getValue().trim();
			input.setValue("");
			this.#submit(this.#focus, text);
		} else {
			input.handleInput(data);
		}
		this.#deps.requestRender();
	}

	#handleMouse(data: string): void {
		const event = parseSgrMouse(data);
		if (!event) return;
		if (event.wheel !== null) {
			this.#scroll(event.wheel * 3);
			this.#deps.requestRender();
			return;
		}
		if (!event.leftClick) return;
		const bodyHeight = Math.max(1, this.#deps.terminalRows() - CHROME_LINES);
		if (event.row === BODY_TOP + bodyHeight + 1) {
			this.focusPane(undefined);
		} else {
			const y = event.row - BODY_TOP + this.#scrollTop;
			const x = event.col - 2;
			const pane = this.#panes.find(p => x >= p.x && x < p.x + p.w && y >= p.y && y < p.y + p.h);
			if (!pane) return;
			this.#focus = pane.id;
		}
		this.#deps.requestRender();
	}

	#scroll(delta: number): void {
		this.#followFocus = false;
		this.#scrollTop = Math.max(0, this.#scrollTop + delta);
	}

	/** Panes in order, then the global input. */
	#cycleFocus(direction: 1 | -1): void {
		const order: Array<string | undefined> = [...this.#panes.map(pane => pane.id), undefined];
		const index = order.indexOf(this.#focus);
		this.focusPane(order[(index + direction + order.length) % order.length]);
	}

	#moveVertical(direction: 1 | -1): void {
		const current = this.#panes.find(pane => pane.id === this.#focus);
		if (!current) {
			// From the global input, ↑ goes to the bottom-left pane.
			if (direction < 0) {
				const last = this.#panes.at(-1);
				const lastRow = this.#panes.filter(pane => pane.y === last?.y);
				this.focusPane(lastRow[0]?.id);
			}
			return;
		}
		const candidates = this.#panes.filter(pane => (direction > 0 ? pane.y > current.y : pane.y < current.y));
		if (candidates.length === 0) {
			if (direction > 0) this.focusPane(undefined);
			return;
		}
		const nearestY = direction > 0 ? Math.min(...candidates.map(p => p.y)) : Math.max(...candidates.map(p => p.y));
		const rowPanes = candidates.filter(pane => pane.y === nearestY);
		rowPanes.sort((a, b) => Math.abs(a.x - current.x) - Math.abs(b.x - current.x));
		this.focusPane(rowPanes[0]?.id);
	}

	#moveHorizontal(direction: 1 | -1): void {
		const current = this.#panes.find(pane => pane.id === this.#focus);
		if (!current) return;
		const neighbor = this.#panes.find(
			pane => pane.y === current.y && (direction > 0 ? pane.x > current.x : pane.x < current.x),
		);
		if (neighbor) this.focusPane(neighbor.id);
	}

	#submit(id: string | undefined, text: string): void {
		const workers = this.#workerPanes();
		if (!text) {
			const pane = this.#panes.find(p => p.id === id);
			if (pane?.kind === "agent") this.#deps.openAgent(pane.id);
			return;
		}
		if (text.startsWith("/")) {
			const [command, ...rest] = text.split(/\s+/);
			if (command !== PANE_COMMAND) {
				this.#notice = {
					text: `Unknown pane command ${command}. Panes accept ${PANE_COMMAND} [model].`,
					tone: "warning",
				};
				return;
			}
			const host = this.#deps.host;
			if (!host) {
				this.#notice = { text: `${PANE_COMMAND} needs the local session.`, tone: "warning" };
				return;
			}
			const ids = id === undefined ? workers.map(pane => pane.id) : [id];
			if (ids.length === 0) {
				this.#notice = { text: "No workers to set a model for.", tone: "warning" };
				return;
			}
			host.pickModel(ids, rest.join(" ") || undefined, (message, ok) => {
				this.#notice = { text: message, tone: ok ? "success" : "error" };
				this.#deps.requestRender();
			});
			return;
		}
		this.#notice = undefined;
		if (id === MAIN_AGENT_ID) {
			void this.#send(MAIN_AGENT_ID, text, this.#deps.host!.sendOrchestrator(text));
			this.#pulses.push({ at: Date.now(), targets: undefined, orchestrator: true });
			return;
		}
		const targets = id === undefined ? workers : workers.filter(pane => pane.id === id);
		if (targets.length === 0) {
			this.#notice = { text: "No workers to message. Run /swarm to create some.", tone: "warning" };
			return;
		}
		this.#pulses.push({ at: Date.now(), targets: id === undefined ? undefined : new Set([id]) });
		const sends = targets.map(pane =>
			this.#send(
				pane.id,
				text,
				pane.kind === "pending" ? this.#deps.host!.sendWorker(pane.id, text) : this.#deps.sendAgent(pane.id, text),
			),
		);
		if (id !== undefined) return;
		void Promise.all(sends).then(results => {
			const failed = results.filter(ok => !ok).length;
			this.#notice =
				failed === 0
					? { text: `Sent to ${targets.length} worker${targets.length === 1 ? "" : "s"}.`, tone: "success" }
					: {
							text: `Sent to ${targets.length - failed} of ${targets.length} workers; ${failed} failed.`,
							tone: "error",
						};
			this.#deps.requestRender();
		});
	}

	/** Track one delivery: a failure stays on the pane's status line until its next send. */
	async #send(id: string, text: string, delivery: Promise<void>): Promise<boolean> {
		this.#errors.delete(id);
		try {
			await delivery;
			return true;
		} catch (error) {
			this.#errors.set(id, error instanceof Error ? error.message : String(error));
			// Keep the undelivered text so it can be retried.
			const input = this.#input(id);
			if (!input.getValue()) input.setValue(text);
			return false;
		} finally {
			this.#deps.requestRender();
		}
	}
}
