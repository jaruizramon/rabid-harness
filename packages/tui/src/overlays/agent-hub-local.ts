/**
 * The Agent Hub's local-rig line: whether agents on the one local model really
 * run side by side or queue behind a single slot. The host supplies the manager
 * read; this file owns the decision and the wording so both render paths agree.
 */
import type { ObservableSession } from "./session-observer-registry";
import type { AgentRecordLike } from "./agent-hub-types";

/** Loaded local model as reported by the llama manager. `slots`/`busy` are absent when it did not say. */
export interface LocalRigSnapshot {
	readonly model: string;
	readonly slots: number | undefined;
	readonly busy: number | undefined;
}

/** Host hooks: one manager read, and which providers are local. */
export interface LocalRigSource {
	poll(): Promise<LocalRigSnapshot | undefined>;
	isLocalProvider(provider: string): boolean;
}

export interface LocalRigCounts {
	/** Local agents mid-turn. */
	readonly running: number;
	/** Local agents running or parked with a live session. */
	readonly live: number;
}

export interface LocalRigNotice {
	readonly text: string;
	/** True when running local agents outnumber slots. */
	readonly warn: boolean;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Provider of the model behind a row's work, mirroring the model badge's source order. */
export function agentProvider(ref: AgentRecordLike, observed: ObservableSession | undefined): string | undefined {
	const progress = observed?.progress;
	const serving = ref.session?.servingModel;
	const selector =
		(serving?.isFallback ? serving.selector : undefined) ??
		(progress?.resolvedModelIsFallback ? progress.resolvedModel : undefined) ??
		(ref.history?.resolvedModelIsFallback ? ref.history.resolvedModel : undefined) ??
		progress?.resolvedModel ??
		ref.history?.resolvedModel ??
		serving?.selector;
	if (selector) {
		const slash = selector.indexOf("/");
		return slash > 0 ? selector.slice(0, slash) : undefined;
	}
	return ref.session?.model?.provider;
}

export function countLocalAgents(
	refs: readonly AgentRecordLike[],
	observedFor: (id: string) => ObservableSession | undefined,
	isLocalProvider: (provider: string) => boolean,
): LocalRigCounts {
	let running = 0;
	let live = 0;
	for (const ref of refs) {
		const isRunning = ref.status === "running";
		if (!isRunning && !(ref.status === "parked" && ref.session)) continue;
		const provider = agentProvider(ref, observedFor(ref.id));
		if (!provider || !isLocalProvider(provider)) continue;
		live++;
		if (isRunning) running++;
	}
	return { running, live };
}

/** The line to show, or undefined when there is no loaded local model or no local agent. */
export function localRigNotice(snapshot: LocalRigSnapshot | undefined, counts: LocalRigCounts): LocalRigNotice | undefined {
	if (!snapshot || counts.live === 0) return undefined;
	const parts = [`local: ${snapshot.model}`];
	if (snapshot.slots !== undefined) parts.push(plural(snapshot.slots, "slot"));
	if (snapshot.busy !== undefined) parts.push(`${snapshot.busy} busy`);
	parts.push(plural(counts.live, "local agent"));
	if (snapshot.slots !== undefined && counts.running > snapshot.slots) {
		const tail = snapshot.slots === 1 ? "they run one at a time" : `only ${snapshot.slots} run at once`;
		return {
			text: `local: ${snapshot.model} · ${counts.running} local agents share ${plural(snapshot.slots, "slot")} — ${tail}`,
			warn: true,
		};
	}
	return { text: parts.join(" · "), warn: false };
}
