/**
 * Slot-aware placement of subagents on the local rig.
 *
 * A subagent without a model of its own inherits the session model, so every
 * child of a local session used to queue on the one GPU serving that model
 * while another GPU sat idle. Before such a spawn, this asks the llama manager
 * what each GPU serves and places the child on the one with the most free
 * slots.
 *
 * A placement is held for the child's whole run, not per request: a child
 * between two turns looks idle to the engine, and spawns made in one batch all
 * read the same "free" slot. One slot stays with the main session on the GPU
 * serving its model. When this process's children fill every slot, further
 * top-level spawns wait for one to finish; nested spawns never wait, because
 * their parent holds a slot until they return.
 */
import type { Api, Model } from "@rabid/ai";
import { logger } from "@rabid/utils";
import { resolveModelOverride } from "../config/model-resolver";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import {
	activeModel,
	fetchLocalGpuStates,
	LOCAL_PROVIDERS,
	type LlamaManagerState,
	localSlotSummary,
} from "../rabid/llama-manager";

/** What one GPU serves now. */
interface LocalGpu {
	readonly index: number;
	readonly modelId: string;
	readonly port: number;
	readonly slots: number;
	/** Requests the engine reports as running or queued, from any process. */
	readonly load: number;
}

interface Candidate {
	readonly gpu: LocalGpu;
	readonly model: Model<Api>;
	/** Children this process may run here: every slot but the main session's. */
	readonly capacity: number;
}

export interface LocalSlotRouteRequest {
	/** Patterns the child would inherit from its session. */
	readonly patterns: readonly string[];
	/** The main session's model, whose slot is kept free. */
	readonly mainModel: Model<Api> | undefined;
	readonly registry: ModelRegistry;
	readonly settings: Settings;
	/** Wait while every slot is taken by this process's children. False for nested spawns. */
	readonly wait: boolean;
	readonly signal?: AbortSignal;
}

export interface LocalSlotRoute {
	/** Selector to run the child on. */
	readonly pattern: string;
	readonly note: string;
	/** Gives the slot back; safe to call more than once. */
	release(): void;
}

/** Running children by engine port. */
const assigned = new Map<number, number>();
const waiters = new Set<() => void>();

function loopbackPort(model: Model<Api>): number | undefined {
	try {
		const url = new URL(model.baseUrl);
		const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname.startsWith("127.");
		return loopback ? Number(url.port || (url.protocol === "https:" ? 443 : 80)) : undefined;
	} catch {
		return undefined;
	}
}

function readGpus(states: readonly LlamaManagerState[]): LocalGpu[] {
	return states.flatMap((state, position): LocalGpu[] => {
		const active = activeModel(state);
		if (active?.status !== "loaded") return [];
		const summary = localSlotSummary(active);
		// NInfer has no slot probe, so its launch flag is the only figure.
		const slots = summary?.slots ?? active.slots_requested ?? 1;
		const busy = summary?.busy ?? summary?.rows.filter(row => row.busy).length ?? 0;
		return [
			{
				index: state.gpu.target?.index ?? position,
				modelId: active.id,
				port: state.server.router_port,
				slots: Math.max(1, slots),
				load: busy + (summary?.queued ?? 0),
			},
		];
	});
}

/** Whether requests for `model` reach `gpu`. Local providers may go through the primary GPU's front door on another port. */
function servedBy(model: Model<Api>, gpu: LocalGpu, primary: boolean): boolean {
	if (model.id !== gpu.modelId) return false;
	const port = loopbackPort(model);
	return port === gpu.port || (primary && port !== undefined && LOCAL_PROVIDERS.includes(model.provider));
}

/** The registry entry for what `gpu` serves; rediscovers its provider when the model was swapped since startup. */
async function findModel(
	gpu: LocalGpu,
	primary: boolean,
	preferred: Model<Api>,
	registry: ModelRegistry,
): Promise<Model<Api> | undefined> {
	if (servedBy(preferred, gpu, primary)) return preferred;
	const lookup = () => {
		const served = registry.getAvailable().filter(model => servedBy(model, gpu, primary));
		return served.find(model => loopbackPort(model) === gpu.port) ?? served[0];
	};
	const known = lookup();
	if (known) return known;
	const provider = registry.getAvailable().find(model => loopbackPort(model) === gpu.port)?.provider;
	if (!provider) return undefined;
	await registry.refreshDiscoverableProviders([provider], "online");
	return lookup();
}

function reserve(port: number): () => void {
	assigned.set(port, (assigned.get(port) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const left = (assigned.get(port) ?? 1) - 1;
		if (left > 0) assigned.set(port, left);
		else assigned.delete(port);
		for (const wake of waiters) wake();
	};
}

/** Resolves on the next release; rejects when `signal` aborts. */
function nextRelease(signal: AbortSignal | undefined): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => reject(signal?.reason);
	waiters.add(resolve);
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise.finally(() => {
		waiters.delete(resolve);
		signal?.removeEventListener("abort", onAbort);
	});
}

/**
 * Place one inherited-model subagent. Returns undefined, leaving the spawn as
 * it was, when the inherited model is not served by the rig, the manager does
 * not answer, or no GPU has a slot to offer besides the main session's.
 */
export async function routeToLocalSlot(request: LocalSlotRouteRequest): Promise<LocalSlotRoute | undefined> {
	const { registry, settings, signal } = request;
	const inherited = resolveModelOverride([...request.patterns], registry, settings);
	const preferred = inherited.model;
	if (!preferred || loopbackPort(preferred) === undefined) return undefined;

	while (true) {
		signal?.throwIfAborted();
		const candidates: Candidate[] = [];
		try {
			const gpus = readGpus(await fetchLocalGpuStates(signal));
			// Another loopback server (LM Studio, Ollama) is not the rig's to place.
			if (!gpus.some((gpu, position) => servedBy(preferred, gpu, position === 0))) return undefined;
			for (const [position, gpu] of gpus.entries()) {
				const primary = position === 0;
				const model = await findModel(gpu, primary, preferred, registry);
				if (!model) continue;
				const holdsMain = request.mainModel !== undefined && servedBy(request.mainModel, gpu, primary);
				candidates.push({ gpu, model, capacity: gpu.slots - (holdsMain ? 1 : 0) });
			}
		} catch (error) {
			signal?.throwIfAborted();
			logger.debug("Local slot routing skipped", { error: String(error) });
			return undefined;
		}

		const usable = candidates.filter(candidate => candidate.capacity > 0);
		if (usable.length === 0) return undefined;
		// From here to reserve() nothing awaits, so concurrent spawns see each other's slots.
		const open = usable.filter(({ gpu, capacity }) => (assigned.get(gpu.port) ?? 0) < capacity);
		if (open.length === 0 && request.wait) {
			await nextRelease(signal);
			continue;
		}
		const free = ({ gpu, capacity }: Candidate) => capacity - Math.max(assigned.get(gpu.port) ?? 0, gpu.load);
		const best = (open.length > 0 ? open : usable).reduce((left, right) => {
			const difference = free(right) - free(left);
			return difference > 0 || (difference === 0 && right.model === preferred) ? right : left;
		});
		const level = inherited.explicitThinkingLevel && inherited.thinkingLevel ? `:${inherited.thinkingLevel}` : "";
		return {
			pattern: `${best.model.provider}/${best.model.id}${level}`,
			note: `GPU ${best.gpu.index}: ${Math.max(0, free(best))} of ${best.gpu.slots} slots free`,
			release: reserve(best.gpu.port),
		};
	}
}
