import type { ApiKeyResolver } from "@rabid/ai";
import { resolveApiKeyOnce } from "@rabid/ai/auth-retry";
import { transcribeAudio } from "@rabid/ai/transcription";
import type { Api, Model } from "@rabid/catalog/types";
import { isAnthropicOAuthToken } from "@rabid/catalog/utils";
import { AudioCapture } from "@rabid/natives";
import type { ModelBrowserRegistry } from "@rabid/tui/overlays/model-browser";
import { logger } from "@rabid/utils";
import { resolveRoleChain } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import { type Settings, settings } from "../config/settings";
import { type SttStreamHandle, type SttStreamOptions, sttClient } from "./asr-client";
import { startClaudeVoiceStream } from "./claude-voice-stream";
import { downloadSttModel, isSttModelCached } from "./downloader";
import { resolveSttModelSpec, type SttModelKey } from "./models";
import { evaluateSubmitTrigger } from "./submit-trigger";
import { encodePcm16Wav, floatToPcm16 } from "./wav";

import { cfgSttLanguage, cfgSttProvider, cfgSttSubmitTrigger, type SttProvider } from "./settings";

export type SttState = "idle" | "recording" | "transcribing";

/** How a capture reports progress and state to its host. */
export interface SttCallbacks {
	showWarning(msg: string): void;
	showStatus(msg: string): void;
	onStateChange(state: SttState): void;
	/** Keep this capture as a draft, without interpreting submit commands. */
	manualSubmit?: boolean;
}

/** The slice of a text input the controller dictates into. */
export interface SttTarget {
	setVolatileText(text: string): void;
	clearVolatileText(): void;
	commitVolatileText(text: string): void;
	submit(): void;
	deleteBeforeCursor(count: number): void;
}

interface CaptureHandle {
	stop(): void;
}

type CaptureFactory = (onAudio: (error: Error | null, samples: Float32Array) => void) => CaptureHandle;

/** Opens a live stream; `onError` reports a failure that kills it before stop(). */
type StreamOpener = (options: SttStreamOptions, onError: (message: string) => void) => SttStreamHandle;

/** Model API each pinned engine draws from the dictation role; `auto` takes the role as configured. */
const PROVIDER_API: Record<SttProvider, Api | undefined> = {
	auto: undefined,
	local: "local-inference",
	cloud: "openai-transcriptions",
	claude: undefined,
};

interface SttRegistry extends ModelBrowserRegistry {
	resolver(model: Model<Api>, sessionId?: string): ApiKeyResolver;
}

export interface STTControllerDependencies {
	settings: Settings;
	registry: SttRegistry;
	getSessionId?: () => string;
}

/** Coordinates native microphone capture with streaming local, buffered cloud, or streaming Claude transcription. */
export class STTController {
	#state: SttState = "idle";
	#resolvedModelKey: SttModelKey | null = null;
	#toggling = false;
	#stopAfterStart = false;
	/** Cancels the start in flight: its model preflight wait and whatever start step follows it. */
	#startAbort: AbortController | null = null;
	#disposed = false;
	readonly #createCapture: CaptureFactory;
	readonly #settings: Settings;
	readonly #registry: SttRegistry | undefined;
	readonly #getSessionId: (() => string) | undefined;

	// Live streaming capture.
	#stream: SttStreamHandle | null = null;
	#streamRecorder: CaptureHandle | null = null;
	#streamEditor: SttTarget | null = null;
	/** Callbacks of the running capture, from the {@link start} that began it. */
	#streamCallbacks: SttCallbacks | null = null;
	#streamCommitted = false;
	#streamAbort: AbortController | null = null;
	#streamUtterance = "";

	// Buffered cloud capture.
	#cloudModel: Model<Api> | null = null;
	/** Captured cloud-dictation audio, converted to 16-bit PCM on arrival (half the Float32 footprint). */
	#cloudAudio: Int16Array[] = [];

	/** Creates a controller; tests may replace the hardware capture boundary. */
	constructor();
	constructor(createCapture: CaptureFactory);
	constructor(dependencies: STTControllerDependencies);
	constructor(createCapture: CaptureFactory, dependencies: STTControllerDependencies);
	constructor(
		createCaptureOrDependencies?: CaptureFactory | STTControllerDependencies,
		dependencies?: STTControllerDependencies,
	) {
		if (typeof createCaptureOrDependencies === "function") {
			this.#createCapture = createCaptureOrDependencies;
			this.#settings = dependencies?.settings ?? settings;
			this.#registry = dependencies?.registry;
			this.#getSessionId = dependencies?.getSessionId;
		} else {
			this.#createCapture = onAudio => new AudioCapture(16_000, onAudio);
			this.#settings = createCaptureOrDependencies?.settings ?? settings;
			this.#registry = createCaptureOrDependencies?.registry;
			this.#getSessionId = createCaptureOrDependencies?.getSessionId;
		}
	}

	get state(): SttState {
		return this.#state;
	}

	#setState(state: SttState, options: SttCallbacks): void {
		this.#state = state;
		options.onStateChange(state);
	}

	/** Start dictating into `editor`, reporting to `options` until the capture ends. A no-op while a
	 *  capture is starting, recording, or transcribing. */
	async start(editor: SttTarget, options: SttCallbacks): Promise<void> {
		if (this.#state === "transcribing") options.showStatus("Transcription in progress...");
		if (this.#disposed || this.#toggling || this.#state !== "idle") return;
		await this.#transition(options, () => this.#start(editor, options));
	}

	/** Stop the running capture and transcribe it. A capture still starting is cancelled: a pending
	 *  model preflight stops waiting (the worker keeps loading), otherwise it stops once it is up.
	 *  A no-op unless starting or recording. */
	async stop(): Promise<void> {
		if (this.#toggling) {
			if (this.#state === "idle" || this.#state === "recording") this.#stopAfterStart = true;
			if (this.#state === "idle") this.#startAbort?.abort();
			return;
		}
		const callbacks = this.#streamCallbacks;
		if (this.#state === "recording" && callbacks) await this.#transition(callbacks, () => this.#stop(callbacks));
	}

	/** Stop a capture that is starting or recording; otherwise start one into `editor`. */
	async toggle(editor: SttTarget, options: SttCallbacks): Promise<void> {
		if (this.#state === "recording" || (this.#toggling && this.#state === "idle")) await this.stop();
		else await this.start(editor, options);
	}

	/** Run one start/stop step, then honor a stop requested while it was in flight. */
	async #transition(options: SttCallbacks, step: () => Promise<void>): Promise<void> {
		this.#toggling = true;
		try {
			await step();
			if (this.#stopAfterStart && this.#state === "recording") {
				this.#stopAfterStart = false;
				await this.#stop(options);
			} else if (this.#state !== "recording") {
				this.#stopAfterStart = false;
			}
		} finally {
			this.#toggling = false;
		}
	}

	/** The dictation model for the configured engine (`stt.provider`): the role chain within that engine's API. */
	#resolveModel(): Model<Api> | undefined {
		if (!this.#registry) return undefined;
		const api = PROVIDER_API[cfgSttProvider.get(this.#settings)];
		let pool = roleCandidatePool("dictation", this.#settings, this.#registry);
		if (api) pool = pool.filter(model => model.api === api);
		const chained = resolveRoleChain("dictation", this.#settings, pool)[0]?.model;
		// A pinned cloud engine takes any available transcription model when the role names none;
		// a pinned local engine falls back to the default on-device tier (resolveSttModelSpec).
		return chained ?? (api === "openai-transcriptions" ? pool[0] : undefined);
	}

	#resolveModelKey(model = this.#resolveModel()): SttModelKey {
		return resolveSttModelSpec(model?.id).key;
	}

	async #ensureDeps(options: SttCallbacks, modelKey: SttModelKey, signal: AbortSignal): Promise<SttModelKey | null> {
		// Keyed on the resolved role model rather than a one-shot flag: changing
		// modelRoles.dictation mid-session re-runs preflight for the new model.
		if (this.#resolvedModelKey === modelKey) return modelKey;
		try {
			// Native streaming needs a ready recognizer before the microphone opens;
			// otherwise the first words queue behind a cold model load. Buffered
			// models can still warm in the background while recording.
			const spec = resolveSttModelSpec(modelKey);
			const online = spec.engine === "sherpa" && spec.mode === "online";
			if (!online && (await isSttModelCached(modelKey))) {
				this.#warmModel(modelKey);
			} else {
				await downloadSttModel(modelKey, undefined, { signal });
			}
			this.#resolvedModelKey = modelKey;
			return modelKey;
		} catch (err) {
			// A cancelled start is not a setup failure; the worker finishes the load for the next start.
			if (signal.aborted) return null;
			const msg = err instanceof Error ? err.message : "Failed to setup STT dependencies";
			options.showWarning(msg);
			logger.error("STT dependency setup failed", { error: msg });
			return null;
		}
	}

	/** Warm the speech model in the worker without blocking recording. The worker
	 *  memoizes the load, so the stream/transcribe path reuses it and the model is
	 *  hot by the time recording stops. Only called when the weights are already
	 *  cached, so no network fetch happens. On load failure (corrupt cache, OOM,
	 *  runtime install) invalidate the resolved key so the next toggle re-runs
	 *  preflight and retries instead of skipping it forever. */
	#warmModel(modelKey: SttModelKey): void {
		void downloadSttModel(modelKey).catch(err => {
			// Guard against a concurrent model switch clobbering a newer resolution.
			if (!this.#disposed && this.#resolvedModelKey === modelKey) this.#resolvedModelKey = null;
			logger.debug("stt: background model warmup failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		});
	}

	async #start(editor: SttTarget, options: SttCallbacks): Promise<void> {
		const abort = new AbortController();
		this.#startAbort = abort;
		try {
			await this.#startWith(editor, options, abort.signal);
		} finally {
			if (this.#startAbort === abort) this.#startAbort = null;
		}
	}

	async #startWith(editor: SttTarget, options: SttCallbacks, signal: AbortSignal): Promise<void> {
		const provider = cfgSttProvider.get(this.#settings);
		if (provider === "claude") {
			await this.#startClaude(editor, options, signal);
			return;
		}
		let model = this.#resolveModel();
		if (provider === "cloud" && !model) {
			options.showWarning(
				"No cloud speech-to-text model is available. Add an OpenAI-compatible transcription provider (e.g. openai/whisper-1) or switch engines with /voice local|claude.",
			);
			return;
		}
		if (model?.api === "openai-transcriptions") {
			this.#startBuffered(editor, options, model);
			return;
		}
		if (model && model.api !== "local-inference") {
			options.showWarning(`Unsupported speech-to-text API: ${model.api}`);
			return;
		}

		let modelKey = await this.#ensureDeps(options, this.#resolveModelKey(model), signal);
		if (!modelKey || signal.aborted) return;
		model = this.#resolveModel();
		if (model?.api === "openai-transcriptions") {
			this.#startBuffered(editor, options, model);
			return;
		}
		if (model && model.api !== "local-inference") {
			options.showWarning(`Unsupported speech-to-text API: ${model.api}`);
			return;
		}
		const startModelKey = this.#resolveModelKey(model);
		if (startModelKey !== modelKey) {
			modelKey = await this.#ensureDeps(options, startModelKey, signal);
			if (!modelKey || signal.aborted) return;
		}
		const localKey = modelKey;
		await this.#startStreaming(editor, options, localKey, streamOptions =>
			sttClient.startStream(localKey, streamOptions),
		);
	}

	// ── Claude streaming ────────────────────────────────────────────

	async #startClaude(editor: SttTarget, options: SttCallbacks, signal: AbortSignal): Promise<void> {
		const accessToken = await this.#claudeAccessToken(options, signal);
		if (!accessToken || signal.aborted) return;
		await this.#startStreaming(editor, options, "claude", (streamOptions, onError) =>
			startClaudeVoiceStream({ ...streamOptions, accessToken, onError }),
		);
	}

	/** Claude.ai OAuth bearer from the `anthropic` provider credentials; API keys are refused by the service. */
	async #claudeAccessToken(options: SttCallbacks, signal: AbortSignal): Promise<string | undefined> {
		const anthropic = this.#registry?.getAvailable("all").find(model => model.provider === "anthropic");
		let token: string | undefined;
		if (anthropic && this.#registry) {
			try {
				token = await resolveApiKeyOnce(this.#registry.resolver(anthropic, this.#getSessionId?.()), signal);
			} catch (err) {
				if (signal.aborted) return undefined;
				logger.debug("stt: Claude credential lookup failed", {
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		if (token && isAnthropicOAuthToken(token)) return token;
		if (!signal.aborted) {
			options.showWarning(
				token
					? "Claude dictation needs a Claude.ai subscription login, not an API key. Run /login anthropic, or switch engines with /voice local|cloud."
					: "Claude dictation needs a Claude.ai login. Run /login anthropic, or switch engines with /voice local|cloud.",
			);
		}
		return undefined;
	}

	async #stop(options: SttCallbacks): Promise<void> {
		if (this.#cloudModel) await this.#stopBuffered(options);
		else await this.#stopStreaming(options);
	}

	// ── Buffered cloud transcription ────────────────────────────────

	#startBuffered(editor: SttTarget, options: SttCallbacks, model: Model<Api>): void {
		this.#streamEditor = editor;
		this.#streamCallbacks = options;
		this.#streamCommitted = false;
		this.#streamUtterance = "";
		this.#streamAbort = new AbortController();
		this.#cloudModel = model;
		this.#cloudAudio = [];

		try {
			this.#streamRecorder = this.#createCapture((error, samples) => {
				if (this.#disposed || this.#cloudModel !== model || this.#state !== "recording") return;
				if (error) {
					logger.error("Native microphone capture failed", { error: error.message });
					const recorder = this.#streamRecorder;
					this.#streamRecorder = null;
					try {
						recorder?.stop();
					} catch (cause) {
						logger.debug("stt: microphone cleanup failed", {
							error: cause instanceof Error ? cause.message : String(cause),
						});
					}
					this.#streamAbort?.abort(error);
					this.#streamEditor?.clearVolatileText();
					this.#cleanupCloud();
					this.#setState("idle", options);
					options.showWarning(error.message);
					return;
				}
				if (samples.length > 0) this.#cloudAudio.push(floatToPcm16(samples));
			});
		} catch (err) {
			this.#streamAbort?.abort();
			this.#cleanupCloud();
			const msg = err instanceof Error ? err.message : "Failed to start microphone capture";
			options.showWarning(msg);
			logger.error("STT recording failed to start", { error: msg });
			return;
		}

		this.#setState("recording", options);
		logger.debug("STT buffered recording started", { model: `${model.provider}/${model.id}` });
	}

	async #stopBuffered(options: SttCallbacks): Promise<void> {
		const model = this.#cloudModel;
		const recorder = this.#streamRecorder;
		const abort = this.#streamAbort;
		if (!model || !abort || !this.#registry) {
			this.#cleanupCloud();
			this.#setState("idle", options);
			return;
		}

		this.#setState("transcribing", options);
		options.showStatus("Transcribing...");
		try {
			recorder?.stop();
		} catch (err) {
			logger.debug("stt: buffered recorder stop failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		this.#streamRecorder = null;

		let failed = false;
		let finalText = "";
		try {
			const language = cfgSttLanguage.get(this.#settings);
			const result = await transcribeAudio(
				model,
				{
					audio: encodePcm16Wav(this.#cloudAudio),
					mimeType: "audio/wav",
					fileName: "dictation.wav",
					responseFormat: "json",
					...(language && { language }),
				},
				{
					apiKey: this.#registry.resolver(model, this.#getSessionId?.()),
					signal: abort.signal,
				},
			);
			finalText = result.text.trim();
		} catch (err) {
			failed = true;
			if (!this.#disposed) {
				const msg = err instanceof Error ? err.message : "Transcription failed";
				options.showWarning(msg);
				logger.error("STT cloud transcription failed", { error: msg });
			}
		}
		if (this.#disposed) {
			this.#cleanupCloud();
			return;
		}

		this.#finishTranscript(finalText, failed, options);
		this.#cleanupCloud();
		this.#setState("idle", options);
	}

	#cleanupCloud(): void {
		this.#cloudModel = null;
		this.#cloudAudio = [];
		this.#streamRecorder = null;
		this.#streamEditor = null;
		this.#streamCallbacks = null;
		this.#streamCommitted = false;
		this.#streamAbort = null;
		this.#streamUtterance = "";
	}

	// ── Live streaming ──────────────────────────────────────────────

	/** Segment text gets a leading space once a prior segment is committed, so
	 *  phrases join naturally; the first phrase is inserted at the cursor as-is. */
	#prefixed(text: string): string {
		const normalized = text.replace(/\s+/g, " ").trim();
		if (!normalized) return "";
		return this.#streamCommitted ? ` ${normalized}` : normalized;
	}

	async #startStreaming(editor: SttTarget, options: SttCallbacks, label: string, open: StreamOpener): Promise<void> {
		const language = cfgSttLanguage.get(this.#settings);
		this.#streamEditor = editor;
		this.#streamCallbacks = options;
		this.#streamCommitted = false;
		this.#streamUtterance = "";
		this.#streamAbort = new AbortController();
		const stream = open(
			{
				language: language || undefined,
				signal: this.#streamAbort.signal,
				onPartial: text => {
					if (this.#disposed || this.#state !== "recording") return;
					this.#streamEditor?.setVolatileText(this.#prefixed(text));
				},
				onSegment: text => {
					if (this.#disposed) return;
					const prefixed = this.#prefixed(text);
					if (prefixed) {
						this.#streamEditor?.commitVolatileText(prefixed);
						this.#streamCommitted = true;
						this.#streamUtterance += prefixed;
					} else {
						this.#streamEditor?.clearVolatileText();
					}
				},
			},
			message => {
				if (this.#disposed || this.#stream !== stream || this.#state !== "recording") return;
				logger.error("STT stream failed", { stream: label, error: message });
				this.#abortStream(stream, options, message);
			},
		);
		this.#stream = stream;
		let recorder: CaptureHandle;
		try {
			recorder = this.#createCapture((error, samples) => {
				if (this.#disposed || this.#stream !== stream || this.#state !== "recording") return;
				if (error) {
					logger.error("Native microphone capture failed", { error: error.message });
					this.#abortStream(stream, options, error.message, error);
					return;
				}
				stream.pushAudio(samples);
			});
		} catch (err) {
			stream.cancel();
			this.#cleanupStream();
			const msg = err instanceof Error ? err.message : "Failed to start microphone capture";
			options.showWarning(msg);
			logger.error("STT recording failed to start", { error: msg });
			return;
		}
		this.#streamRecorder = recorder;
		this.#setState("recording", options);
		logger.debug("STT live recording started", { stream: label });
	}

	/** End a live capture that failed mid-recording (microphone or stream): stop the mic, drop the volatile text, warn. */
	#abortStream(stream: SttStreamHandle, options: SttCallbacks, message: string, cause?: Error): void {
		const recorder = this.#streamRecorder;
		this.#streamRecorder = null;
		try {
			recorder?.stop();
		} catch (err) {
			logger.debug("stt: microphone cleanup failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		this.#streamAbort?.abort(cause ?? new Error(message));
		stream.cancel();
		this.#streamEditor?.clearVolatileText();
		this.#cleanupStream();
		this.#setState("idle", options);
		options.showWarning(message);
	}

	async #stopStreaming(options: SttCallbacks): Promise<void> {
		const stream = this.#stream;
		const recorder = this.#streamRecorder;
		if (!stream) {
			this.#setState("idle", options);
			return;
		}
		this.#setState("transcribing", options);
		// Stop the mic first so no further audio is fed, then flush the worker.
		try {
			recorder?.stop();
		} catch (err) {
			logger.debug("stt: streaming recorder stop failed", {
				error: err instanceof Error ? err.message : String(err),
			});
		}
		this.#streamRecorder = null;

		let failed = false;
		let finalText = "";
		try {
			finalText = (await stream.stop()).trim();
		} catch (err) {
			failed = true;
			if (!this.#disposed) {
				const msg = err instanceof Error ? err.message : "Transcription failed";
				options.showWarning(msg);
				logger.error("STT live transcription failed", { error: msg });
			}
		}
		if (this.#disposed) {
			this.#cleanupStream();
			return;
		}
		this.#finishTranscript(finalText, failed, options);
		this.#cleanupStream();
		this.#setState("idle", options);
	}

	#cleanupStream(): void {
		this.#stream = null;
		this.#streamRecorder = null;
		this.#streamEditor = null;
		this.#streamCallbacks = null;
		this.#streamCommitted = false;
		this.#streamAbort = null;
		this.#streamUtterance = "";
	}

	#finishTranscript(finalText: string, failed: boolean, options: SttCallbacks): void {
		if (!this.#streamCommitted && finalText) {
			const prefixed = this.#prefixed(finalText);
			this.#streamEditor?.commitVolatileText(prefixed);
			this.#streamCommitted = true;
			this.#streamUtterance = prefixed;
		} else {
			this.#streamEditor?.clearVolatileText();
		}
		if (!failed) options.showStatus(this.#streamCommitted ? "" : "No speech detected.");

		if (!options.manualSubmit && this.#streamCommitted && !failed && this.#streamEditor) {
			const trigger = cfgSttSubmitTrigger.get(this.#settings);
			const { submit, trimTrailing } = evaluateSubmitTrigger(this.#streamUtterance, trigger);
			if (trimTrailing > 0) {
				this.#streamEditor.deleteBeforeCursor(trimTrailing);
			}
			if (submit) {
				this.#streamEditor.submit();
			}
		}
	}

	dispose(): void {
		this.#disposed = true;
		this.#startAbort?.abort();
		if (this.#streamAbort) {
			this.#streamAbort.abort();
			this.#streamAbort = null;
		}
		this.#stream?.cancel();
		try {
			this.#streamRecorder?.stop();
		} catch {
			// best effort cleanup
		}
		this.#cleanupStream();
		this.#cloudModel = null;
		this.#cloudAudio = [];
		this.#state = "idle";
		this.#resolvedModelKey = null;
	}
}
