/**
 * Slot-aware placement of subagents on the local rig.
 *
 * A subagent without a model of its own inherits the session model, so every
 * child of a local session used to queue on the one GPU serving that model
 * while another GPU sat idle. Naming a model did not help when it was not
 * loaded: a single-model engine answers any model name with the one it has.
 * Before a spawn on a rig model, this asks the llama manager what each GPU
 * serves and gives the child a slot that exists. An inherited model goes to the
 * GPU with the most free slots; a chosen one stays on its GPU while that has a
 * slot and moves otherwise.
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
	managerUrl,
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
	/** Patterns the child would run on. */
	readonly patterns: readonly string[];
	/** The model was chosen for this child, not inherited: keep it while its GPU has a slot. */
	readonly pinned?: boolean;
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

const REACH_TIMEOUT_MS = 2_000;

/** Running children by engine port. */
const assigned = new Map<number, number>();
const waiters = new Set<() => void>();

interface RigAddress {
	readonly port: number;
	/** The manager's host is another machine: its proxy serves every GPU on one address, by model name. */
	readonly frontDoor: boolean;
}

/** Where a model is served when its server is on this machine or the manager's; undefined elsewhere. */
function rigAddress(model: Model<Api>): RigAddress | undefined {
	try {
		const url = new URL(model.baseUrl);
		const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || url.hostname.startsWith("127.");
		if (!loopback && url.hostname !== new URL(managerUrl()).hostname) return undefined;
		return { port: Number(url.port || (url.protocol === "https:" ? 443 : 80)), frontDoor: !loopback };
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
	const address = rigAddress(model);
	if (!address) return false;
	return address.port === gpu.port || address.frontDoor || (primary && LOCAL_PROVIDERS.includes(model.provider));
}

/** Whether requests for `model` go to the rig, even if no GPU serves that model now. */
function addressesRig(model: Model<Api>, gpus: readonly LocalGpu[]): boolean {
	const address = rigAddress(model);
	if (!address) return false;
	return LOCAL_PROVIDERS.includes(model.provider) || gpus.some(gpu => gpu.port === address.port);
}

/**
 * Whether `model` answers at its address. A remote front door must also list
 * it: one that does not route by name would answer with another GPU's model.
 */
async function reachable(model: Model<Api>, signal: AbortSignal | undefined): Promise<boolean> {
	const timeout = AbortSignal.timeout(REACH_TIMEOUT_MS);
	try {
		const response = await fetch(`${model.baseUrl.replace(/\/+$/, "")}/models`, {
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
		if (!response.ok || !rigAddress(model)?.frontDoor) {
			await response.body?.cancel();
			return response.ok;
		}
		const listing = (await response.json()) as { data?: Array<{ id?: string }> };
		return listing.data?.some(entry => entry.id === model.id) === true;
	} catch {
		signal?.throwIfAborted();
		return false;
	}
}

/**
 * A reachable registry entry for what `gpu` serves, the wanted model first.
 * Rediscovers the GPU's provider when its model was swapped since startup.
 */
async function findModel(
	gpu: LocalGpu,
	primary: boolean,
	preferred: Model<Api>,
	registry: ModelRegistry,
	signal: AbortSignal | undefined,
): Promise<Model<Api> | undefined> {
	const lookup = async () => {
		const rank = (model: Model<Api>) => (model === preferred ? 0 : rigAddress(model)?.port === gpu.port ? 1 : 2);
		const served = [preferred, ...registry.getAvailable().filter(model => model !== preferred)]
			.filter(model => servedBy(model, gpu, primary))
			.sort((left, right) => rank(left) - rank(right));
		for (const model of served) if (await reachable(model, signal)) return model;
		return undefined;
	};
	const known = await lookup();
	if (known) return known;
	const available = registry.getAvailable();
	if (available.some(model => servedBy(model, gpu, primary))) return undefined;
	const provider = available.find(model => rigAddress(model)?.port === gpu.port)?.provider;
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
 * Place one subagent. Returns undefined, leaving the spawn as it was, when its
 * model does not run on the rig, the manager does not answer, or no reachable
 * GPU has a slot to offer besides the main session's.
 */
export async function routeToLocalSlot(request: LocalSlotRouteRequest): Promise<LocalSlotRoute | undefined> {
	const { registry, settings, signal } = request;
	const wanted = resolveModelOverride([...request.patterns], registry, settings);
	const preferred = wanted.model;
	if (!preferred || !rigAddress(preferred)) return undefined;

	while (true) {
		signal?.throwIfAborted();
		const candidates: Candidate[] = [];
		try {
			const gpus = readGpus(await fetchLocalGpuStates(signal));
			// Another loopback server (LM Studio, Ollama) is not the rig's to place.
			if (!addressesRig(preferred, gpus)) return undefined;
			for (const [position, gpu] of gpus.entries()) {
				const primary = position === 0;
				const model = await findModel(gpu, primary, preferred, registry, signal);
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
		const chosen = request.pinned ? open.find(candidate => candidate.model === preferred) : undefined;
		const best =
			chosen ??
			(open.length > 0 ? open : usable).reduce((left, right) => {
				const difference = free(right) - free(left);
				return difference > 0 || (difference === 0 && right.model === preferred) ? right : left;
			});
		const level = wanted.explicitThinkingLevel && wanted.thinkingLevel ? `:${wanted.thinkingLevel}` : "";
		return {
			pattern: `${best.model.provider}/${best.model.id}${level}`,
			note: `GPU ${best.gpu.index}: ${Math.max(0, free(best))} of ${best.gpu.slots} slots free`,
			release: reserve(best.gpu.port),
		};
	}
}
