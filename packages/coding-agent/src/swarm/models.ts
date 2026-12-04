/**
 * Swarm model inventory shared by the `Alt+S` panel and the `swarm` tool.
 *
 * The checklist is every chat model the session can reach: local llama-server
 * presets (ranked first, annotated with whether their weights are resident) and
 * every authenticated provider. Residency comes from the llama manager — a
 * llama.cpp router only serves the model it has loaded, so the user needs to
 * see which local model is actually usable before picking it.
 */
import type { Model } from "@rabid/ai";
import type { ModelRegistry } from "../config/model-registry";
import { fetchManagerState, isModelLoaded } from "../rabid/llama-manager";

/** Local llama-server providers, ranked above hosted providers in every swarm surface. */
export const LOCAL_PROVIDERS: ReadonlySet<string> = new Set(["llama-rabid", "local-llama"]);

/** Bounded manager probe: a hung manager must not delay the panel or the tool. */
const MANAGER_PROBE_TIMEOUT_MS = 800;

export interface SwarmModelInfo {
	/** `provider/id`, the key every swarm surface exchanges. */
	readonly selector: string;
	readonly provider: string;
	readonly id: string;
	readonly model: Model;
	/** True for llama-server providers. */
	readonly local: boolean;
	/** True when the local weights are loaded (or sleeping but wake on request). */
	readonly loaded: boolean;
	/** Short checklist annotation: `loaded` / `not loaded` for local models. */
	readonly note?: string;
	/** Full annotation for the ask dialog (`local llama-server · loaded`, `provider anthropic`). */
	readonly description: string;
	/** Request window: the manager's configured context for a local preset, else the discovered window. */
	readonly contextWindow: number | null;
	/** Advertised output cap, when the catalog knows one. */
	readonly maxOutputTokens: number | null;
}

interface LocalModelState {
	readonly loaded: ReadonlySet<string>;
	/** Configured context per preset id (models.ini), used when the discovery window is absent. */
	readonly contexts: ReadonlyMap<string, number>;
}

/**
 * Local residency and configured contexts. Any failure (manager down, old
 * manager, timeout) degrades to empty state: the models stay selectable, just
 * without the "loaded" annotation or manager context.
 */
async function residentLocalState(signal?: AbortSignal): Promise<LocalModelState> {
	const probe = AbortSignal.timeout(MANAGER_PROBE_TIMEOUT_MS);
	const combined = signal ? AbortSignal.any([signal, probe]) : probe;
	try {
		const state = await fetchManagerState(combined);
		const loaded = new Set(state.models.filter(model => isModelLoaded(model)).map(model => model.id));
		const contexts = new Map<string, number>();
		for (const model of state.models) {
			if (typeof model.context === "number" && model.context > 0) contexts.set(model.id, model.context);
		}
		return { loaded, contexts };
	} catch {
		return { loaded: new Set(), contexts: new Map() };
	}
}

/** Every reachable chat model, loaded local models first, then other local models, then providers. */
export async function swarmModelCandidates(registry: ModelRegistry, signal?: AbortSignal): Promise<SwarmModelInfo[]> {
	const localState = await residentLocalState(signal);
	const seen = new Set<string>();
	const candidates: SwarmModelInfo[] = [];
	for (const model of registry.getAvailable()) {
		const selector = `${model.provider}/${model.id}`;
		if (seen.has(selector)) continue;
		seen.add(selector);
		const local = LOCAL_PROVIDERS.has(model.provider);
		const loaded = local && localState.loaded.has(model.id);
		// The manager's configured context is what a preset launches with; the
		// discovered window is what the router is actually serving today. Prefer
		// the configured value only when discovery has none.
		const contextWindow = (local ? localState.contexts.get(model.id) : undefined) ?? model.contextWindow ?? null;
		candidates.push({
			selector,
			provider: model.provider,
			id: model.id,
			model,
			local,
			loaded,
			...(local ? { note: loaded ? "loaded" : "not loaded" } : {}),
			description: local ? `local llama-server · ${loaded ? "loaded" : "not loaded"}` : `provider ${model.provider}`,
			contextWindow,
			maxOutputTokens: model.maxTokens ?? null,
		});
	}
	candidates.sort(
		(left, right) =>
			(left.local ? (left.loaded ? 0 : 1) : 2) - (right.local ? (right.loaded ? 0 : 1) : 2) ||
			left.provider.localeCompare(right.provider) ||
			left.id.localeCompare(right.id),
	);
	return candidates;
}

/** The selector a swarm preselects: the session model when reachable, else the loaded local model. */
export function preferredSwarmSelector(
	candidates: readonly SwarmModelInfo[],
	sessionSelector: string | undefined,
): string | undefined {
	if (sessionSelector && candidates.some(candidate => candidate.selector === sessionSelector)) {
		return sessionSelector;
	}
	return candidates.find(candidate => candidate.loaded)?.selector ?? candidates[0]?.selector;
}
