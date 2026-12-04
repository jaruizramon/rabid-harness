/**
 * Swarm panel (`Alt+S`): send one prompt to several models at once.
 *
 * The panel is UI only. The host supplies the model inventory, performs the
 * requests, and streams each answer back with {@link SwarmPanel.appendDelta};
 * closing, running, and aborting are host callbacks. Every selected model runs
 * concurrently — local llama-server models and hosted providers alike — so the
 * panel can compare answers side by side without leaving the session.
 *
 * Phases: `configure` (prompt + model checklist), `running` (streamed answers,
 * Esc aborts), `done` (answers stay readable; Tab returns to the checklist).
 */
import { Editor } from "../components/editor";
import { matchesAppFollowUp, matchesAppInterrupt } from "../keybinding-matchers";
import { matchesKey } from "../keys";
import { getEditorTheme, theme } from "../theme/theme";
import type { Component, TUI } from "../tui";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../utils";
import { bottomBorder, divider, row, topBorder } from "../chrome/overlay-box";
import {
	answerPresets,
	contextPresets,
	defaultSwarmBudgets,
	formatTokens,
	normalizeSwarmBudgets,
	swarmBudgetLimits,
	type SwarmBudgets,
	type SwarmBudgetLimits,
	thinkingPresets,
} from "./swarm-budgets";

/** One selectable model in the swarm checklist. */
export interface SwarmModelChoice {
	/** `provider/id`, the stable key used by every panel callback. */
	selector: string;
	provider: string;
	id: string;
	/** Short annotation after the id (`loaded` / `not loaded` for local models). */
	note?: string;
	/** Request window advertised by the model (local: manager context, else discovered). */
	contextWindow?: number | null;
	/** Advertised output cap. */
	maxOutputTokens?: number | null;
}

/** Lifecycle of one model's answer. */
export type SwarmEntryStatus = "queued" | "running" | "done" | "error" | "aborted";

/** Callbacks the host wires to real inference. */
export interface SwarmPanelCallbacks {
	/** Run `prompt` against every selected selector with the chosen budgets. */
	onRun: (prompt: string, selectors: string[], budgets: SwarmBudgets) => void;
	/** Abort every in-flight request. */
	onAbort: () => void;
	/** The panel was dismissed (Esc while idle, or after a run). */
	onClose: () => void;
}

export interface SwarmPanelOptions extends SwarmPanelCallbacks {
	tui: TUI;
	/** Every model the session can currently reach, local llama models first. */
	models: readonly SwarmModelChoice[];
	/** Selectors checked when the panel opens. */
	selected?: readonly string[];
	/** Prompt prefilled into the editor. */
	prompt?: string;
	/** Initial budgets; defaults are derived from the selected models' limits. */
	budgets?: SwarmBudgets;
}

type SwarmPhase = "configure" | "running" | "done";
type SwarmFocus = "prompt" | "models" | "results";

interface SwarmResult {
	selector: string;
	status: SwarmEntryStatus;
	text: string;
	error?: string;
	startedAt: number;
	endedAt?: number;
}

/** Most rows the prompt editor may grow to before it scrolls internally. */
const PROMPT_ROWS = 4;
/** Minimum height of the checklist/results body on a short terminal. */
const MIN_BODY_ROWS = 4;
/** Checkbox markers; ASCII keeps them readable in every font. */
const CHECKED = "[x]";
const UNCHECKED = "[ ]";

function statusLabel(result: SwarmResult): string {
	switch (result.status) {
		case "queued":
			return "queued";
		case "running":
			return "running";
		case "done": {
			const elapsed = (result.endedAt ?? Date.now()) - result.startedAt;
			return `done ${Math.max(1, Math.round(elapsed / 1000))}s`;
		}
		case "aborted":
			return "aborted";
		case "error":
			return "error";
	}
}

function statusColor(status: SwarmEntryStatus): "accent" | "success" | "error" | "muted" {
	switch (status) {
		case "running":
		case "queued":
			return "accent";
		case "done":
			return "success";
		case "error":
			return "error";
		case "aborted":
			return "muted";
	}
}

/** Fit one styled line into the panel body, cutting with an ellipsis when needed. */
function fit(line: string, width: number): string {
	if (visibleWidth(line) <= width) return line;
	return truncateToWidth(line, width);
}

export class SwarmPanel implements Component {
	readonly #tui: TUI;
	readonly #models: readonly SwarmModelChoice[];
	readonly #editor: Editor;
	readonly #callbacks: SwarmPanelCallbacks;
	#selected = new Set<string>();
	#cursor = 0;
	#listOffset = 0;
	#focus: SwarmFocus = "prompt";
	#phase: SwarmPhase = "configure";
	#results: SwarmResult[] = [];
	#resultScroll = 0;
	#notice: string | undefined;
	#closed = false;
	#budgets: SwarmBudgets;

	constructor(options: SwarmPanelOptions) {
		this.#tui = options.tui;
		this.#models = options.models;
		this.#callbacks = options;
		for (const selector of options.selected ?? []) {
			if (this.#models.some(model => model.selector === selector)) this.#selected.add(selector);
		}
		const limits = this.#limits();
		this.#budgets = normalizeSwarmBudgets(options.budgets ?? defaultSwarmBudgets(limits), limits);
		this.#editor = new Editor(getEditorTheme());
		this.#editor.setBorderVisible(false);
		this.#editor.setPromptGutter("> ");
		this.#editor.setMaxHeight(PROMPT_ROWS);
		this.#editor.placeholder = () => "Ask the swarm…";
		this.#editor.onSubmit = text => {
			// Enter runs; Shift+Enter (tui.input.newLine) stays a newline.
			if (text.trim()) this.#run(text);
		};
		this.#editor.setText(options.prompt ?? "");
	}

	/** Current editor text, so the host can seed the next opening. */
	getPrompt(): string {
		return this.#editor.getText();
	}

	/** Checked selectors in inventory order. */
	getSelectedSelectors(): string[] {
		return this.#models.filter(model => this.#selected.has(model.selector)).map(model => model.selector);
	}

	/** The current run budgets (already clamped to the selected models' limits). */
	getBudgets(): SwarmBudgets {
		return this.#budgets;
	}

	/** Reset the result list for a new run; called by the host before issuing requests. */
	startRun(selectors: readonly string[], budgets?: SwarmBudgets): void {
		if (budgets) this.#budgets = normalizeSwarmBudgets(budgets, this.#limits());
		const now = Date.now();
		this.#results = selectors.map(selector => ({ selector, status: "queued", text: "", startedAt: now }));
		this.#phase = "running";
		this.#focus = "results";
		this.#resultScroll = 0;
		this.#notice = undefined;
		this.#tui.requestRender();
	}

	/** Append streamed answer text; a first delta moves the entry to `running`. */
	appendDelta(selector: string, delta: string): void {
		const result = this.#result(selector);
		if (!result || !delta) return;
		if (result.status === "queued") result.status = "running";
		result.text += delta;
		this.#tui.requestRender();
	}

	/** Mark one model's answer finished, failed, or aborted. */
	finishResult(
		selector: string,
		status: Extract<SwarmEntryStatus, "done" | "error" | "aborted">,
		error?: string,
	): void {
		const result = this.#result(selector);
		if (!result) return;
		if (status === "done" && !result.text.trim()) {
			result.status = "error";
			result.error = "Empty answer";
		} else {
			result.status = status;
			if (error) result.error = error;
		}
		result.endedAt = Date.now();
		this.#tui.requestRender();
	}

	/** Everything settled: Tab returns to the checklist. */
	finishRun(): void {
		this.#phase = "done";
		this.#tui.requestRender();
	}

	/** Abort acknowledged by the host: mark stragglers aborted and settle the phase. */
	markAborted(): void {
		for (const result of this.#results) {
			if (result.status === "queued" || result.status === "running") {
				result.status = "aborted";
				result.endedAt = Date.now();
			}
		}
		if (this.#phase === "running") this.#phase = "done";
		this.#tui.requestRender();
	}

	/** Reject input once the overlay is gone. */
	close(): void {
		this.#closed = true;
	}

	handleInput(data: string): void {
		if (this.#closed) return;
		if (matchesAppInterrupt(data)) {
			if (this.#phase === "running") {
				this.#callbacks.onAbort();
				return;
			}
			this.#callbacks.onClose();
			return;
		}
		if (matchesKey(data, "tab")) {
			this.#cycleFocus();
			return;
		}
		if (this.#focus === "prompt") {
			if (matchesAppFollowUp(data)) {
				const text = this.#editor.getText();
				if (text.trim()) this.#run(text);
				return;
			}
			this.#editor.handleInput(data);
			this.#tui.requestRender();
			return;
		}
		if (this.#focus === "models") {
			if (this.#handleModelKey(data)) return;
			if (matchesAppFollowUp(data)) {
				const text = this.#editor.getText();
				if (text.trim()) this.#run(text);
				return;
			}
			return;
		}
		// results
		if (this.#handleResultKey(data)) return;
		if (matchesAppFollowUp(data) && this.#phase === "done") {
			const text = this.#editor.getText();
			if (text.trim()) this.#run(text);
		}
	}

	/** Host-driven repaint after a streamed delta lands. */
	invalidate(): void {
		this.#tui.requestRender();
	}

	debugState(): Record<string, unknown> {
		return {
			phase: this.#phase,
			focus: this.#focus,
			prompt: this.getPrompt(),
			selected: this.getSelectedSelectors(),
			budgets: this.#budgets,
			cursor: this.#cursor,
			results: this.#results.map(result => ({
				selector: result.selector,
				status: result.status,
				textLength: result.text.length,
			})),
		};
	}

	#result(selector: string): SwarmResult | undefined {
		return this.#results.find(result => result.selector === selector);
	}

	#cycleFocus(): void {
		const order: SwarmFocus[] = this.#phase === "configure" ? ["prompt", "models"] : ["prompt", "models", "results"];
		const index = order.indexOf(this.#focus);
		const next = order[(index + 1) % order.length]!;
		if (next === this.#focus) return;
		this.#focus = next;
		this.#notice = undefined;
		this.#tui.requestRender();
	}

	#run(text: string): void {
		const prompt = text.trim();
		if (!prompt) {
			this.#notice = "Type a prompt first.";
			this.#tui.requestRender();
			return;
		}
		const selectors = this.getSelectedSelectors();
		if (selectors.length === 0) {
			this.#notice = "Select at least one model with Space.";
			this.#focus = "models";
			this.#tui.requestRender();
			return;
		}
		this.#notice = undefined;
		this.#callbacks.onRun(prompt, selectors, this.#budgets);
	}

	#limits(): SwarmBudgetLimits {
		return swarmBudgetLimits(this.#models.filter(model => this.#selected.has(model.selector)));
	}

	/** Re-fit the budgets after a selection change (a smaller window may no longer hold them). */
	#refitBudgets(): void {
		this.#budgets = normalizeSwarmBudgets(this.#budgets, this.#limits());
	}

	/** Cycle one budget through its presets for the current limits. */
	#cycleBudget(kind: "context" | "thinking" | "answer"): void {
		const limits = this.#limits();
		const options =
			kind === "context"
				? contextPresets(limits)
				: kind === "thinking"
					? thinkingPresets(limits)
					: answerPresets(limits);
		const current = this.#budgets[kind];
		const index = options.indexOf(current);
		const next = options[(index + 1) % options.length] ?? current;
		this.#budgets = normalizeSwarmBudgets({ ...this.#budgets, [kind]: next }, limits);
		this.#notice = undefined;
		this.#tui.requestRender();
	}

	#handleModelKey(data: string): boolean {
		const count = this.#models.length;
		if (matchesKey(data, "up")) {
			if (count > 0) this.#cursor = (this.#cursor - 1 + count) % count;
			this.#tui.requestRender();
			return true;
		}
		if (matchesKey(data, "down")) {
			if (count > 0) this.#cursor = (this.#cursor + 1) % count;
			this.#tui.requestRender();
			return true;
		}
		if (matchesKey(data, "pageUp")) {
			this.#cursor = Math.max(0, this.#cursor - 10);
			this.#tui.requestRender();
			return true;
		}
		if (matchesKey(data, "pageDown")) {
			this.#cursor = Math.min(Math.max(0, count - 1), this.#cursor + 10);
			this.#tui.requestRender();
			return true;
		}
		if (matchesKey(data, "space")) {
			const model = this.#models[this.#cursor];
			if (model) {
				if (this.#selected.has(model.selector)) this.#selected.delete(model.selector);
				else this.#selected.add(model.selector);
				this.#refitBudgets();
				this.#notice = undefined;
			}
			this.#tui.requestRender();
			return true;
		}
		if (matchesKey(data, "enter")) {
			const text = this.#editor.getText();
			if (text.trim()) this.#run(text);
			else this.#notice = "Type a prompt first (Tab to the prompt).";
			this.#tui.requestRender();
			return true;
		}
		if (data === "a") {
			for (const model of this.#models) this.#selected.add(model.selector);
			this.#refitBudgets();
			this.#notice = undefined;
			this.#tui.requestRender();
			return true;
		}
		if (data === "n") {
			this.#selected.clear();
			this.#refitBudgets();
			this.#notice = undefined;
			this.#tui.requestRender();
			return true;
		}
		if (data === "c") {
			this.#cycleBudget("context");
			return true;
		}
		if (data === "t") {
			this.#cycleBudget("thinking");
			return true;
		}
		if (data === "o") {
			this.#cycleBudget("answer");
			return true;
		}
		return false;
	}

	#handleResultKey(data: string): boolean {
		const max = Number.MAX_SAFE_INTEGER;
		if (matchesKey(data, "up")) {
			this.#resultScroll = Math.max(0, this.#resultScroll - 1);
			this.#tui.requestRender();
			return true;
		}
		if (matchesKey(data, "down")) {
			this.#resultScroll = Math.min(max, this.#resultScroll + 1);
			this.#tui.requestRender();
			return true;
		}
		if (matchesKey(data, "pageUp")) {
			this.#resultScroll = Math.max(0, this.#resultScroll - 10);
			this.#tui.requestRender();
			return true;
		}
		if (matchesKey(data, "pageDown")) {
			this.#resultScroll = Math.min(max, this.#resultScroll + 10);
			this.#tui.requestRender();
			return true;
		}
		return false;
	}

	#terminalRows(): number {
		return Math.max(12, this.#tui.terminal?.rows || process.stdout.rows || 30);
	}

	#promptRows(width: number): string[] {
		this.#editor.focused = this.#focus === "prompt" && this.#phase !== "running";
		const lines = this.#editor.render(width);
		return lines.slice(0, PROMPT_ROWS).map(line => fit(line, width));
	}

	#headerRow(width: number): string {
		const state =
			this.#phase === "running"
				? theme.fg("accent", "running")
				: this.#phase === "done"
					? theme.fg("success", "finished")
					: theme.fg("muted", "configure");
		return fit(`${theme.bold("Swarm")} · ${state} · ${this.#selected.size} selected`, width);
	}

	#budgetRow(width: number): string {
		const limits = this.#limits();
		const thinking = this.#budgets.thinking === 0 ? "off" : formatTokens(this.#budgets.thinking);
		const row = `ctx ${formatTokens(this.#budgets.context)}/${formatTokens(limits.context)} · think ${thinking} · out ${formatTokens(this.#budgets.answer)}/${formatTokens(limits.answer)}`;
		const hint = this.#focus === "models" && this.#phase !== "running" ? "   c/t/o change" : "";
		return fit(theme.fg("muted", row) + theme.fg("accent", hint), width);
	}

	#modelRows(width: number, rows: number): string[] {
		if (this.#models.length === 0) {
			return [
				fit(
					theme.fg("warning", "No available models. Log in with /login or start llama-server, then reopen."),
					width,
				),
			];
		}
		const window = Math.max(1, Math.min(rows, this.#models.length));
		// Keep the cursor inside the window.
		if (this.#cursor < this.#listOffset) this.#listOffset = this.#cursor;
		if (this.#cursor >= this.#listOffset + window) this.#listOffset = this.#cursor - window + 1;
		const visible = this.#models.slice(this.#listOffset, this.#listOffset + window);
		return visible.map((model, index) => {
			const absolute = this.#listOffset + index;
			const active = absolute === this.#cursor && this.#focus === "models";
			const checked = this.#selected.has(model.selector);
			const marker = active ? theme.fg("accent", ">") : " ";
			const box = checked ? theme.fg("success", CHECKED) : theme.fg("muted", UNCHECKED);
			const provider = theme.fg("muted", `${model.provider}/`);
			const name = checked ? theme.bold(model.id) : model.id;
			const note = model.note ? `  ${theme.fg("muted", model.note)}` : "";
			return fit(`${marker} ${box} ${provider}${name}${note}`, width);
		});
	}

	#resultRows(width: number): string[] {
		const lines: string[] = [];
		for (const result of this.#results) {
			const color = statusColor(result.status);
			const head = `${theme.bold(result.selector)}  ${theme.fg(color, statusLabel(result))}`;
			lines.push(fit(head, width));
			if (result.text) {
				for (const line of wrapTextWithAnsi(result.text.trimEnd(), Math.max(1, width - 2))) {
					lines.push(fit(`  ${line}`, width));
				}
			}
			if (result.error) {
				for (const line of wrapTextWithAnsi(result.error, Math.max(1, width - 2))) {
					lines.push(fit(`  ${theme.fg("error", line)}`, width));
				}
			} else if (result.status === "queued") {
				lines.push(fit(theme.fg("muted", "  waiting…"), width));
			}
			lines.push("");
		}
		return lines;
	}

	#footerRow(width: number): string {
		if (this.#notice) return fit(theme.fg("warning", this.#notice), width);
		if (this.#phase === "running")
			return fit(theme.fg("muted", "Esc abort · ↑/↓ scroll · answers stream in below"), width);
		if (this.#focus === "models")
			return fit(
				theme.fg("muted", "Space toggle · a all · n none · c/t/o budgets · Enter run · Tab prompt · Esc close"),
				width,
			);
		if (this.#phase === "done")
			return fit(theme.fg("muted", "Tab edit · Enter/⌃Enter rerun · ↑/↓ scroll · Esc close"), width);
		if (this.#focus === "prompt")
			return fit(theme.fg("muted", "Enter run · Shift+Enter newline · Tab models · Esc close"), width);
		return fit(theme.fg("muted", "Space toggle · a all · n none · Enter run · Tab prompt · Esc close"), width);
	}

	render(width: number): readonly string[] {
		const total = this.#terminalRows();
		const inner = Math.max(4, width - 4);
		const contentRows = Math.max(1, total - 2);
		const prompt = this.#promptRows(inner);
		const header = this.#headerRow(inner);
		const budget = this.#budgetRow(inner);
		const footer = this.#footerRow(inner);

		const body: string[] = [];
		const fixed = prompt.length + 3 /* divider + header + budget */ + 1; /* footer */
		const bodyRows = Math.max(MIN_BODY_ROWS, contentRows - fixed);

		if (this.#phase === "configure" || this.#focus === "models") {
			body.push(...this.#modelRows(inner, bodyRows));
		} else {
			const lines = this.#resultRows(inner);
			const maxScroll = Math.max(0, lines.length - bodyRows);
			this.#resultScroll = Math.min(this.#resultScroll, maxScroll);
			body.push(...lines.slice(this.#resultScroll, this.#resultScroll + bodyRows));
		}

		const content: string[] = [...prompt, divider(inner), header, budget, ...body, footer];
		while (content.length < contentRows) content.push("");
		const clipped = content.slice(0, contentRows);

		const out: string[] = [topBorder(width, "Swarm — one prompt, many models")];
		for (const line of clipped) out.push(row(line, width));
		out.push(bottomBorder(width));
		return out;
	}
}
