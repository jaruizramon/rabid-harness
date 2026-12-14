/**
 * Claude dictation: Anthropic's `voice_stream` speech-to-text WebSocket, the
 * service behind Claude Code's `/voice`. Authenticated with a Claude.ai OAuth
 * access token; API keys are rejected by the service.
 *
 * Wire protocol (Claude Code 2.1.x):
 * - client → server: binary frames of 16 kHz mono linear16 PCM, plus JSON
 *   `{"type":"KeepAlive"}` (on open, then every 8 s) and `{"type":"CloseStream"}`
 *   once the user stops talking.
 * - server → client: `TranscriptText {data}` — the in-progress segment, refined
 *   in place; `TranscriptEndpoint` — the segment is final; `TranscriptError
 *   {error_code, description}` and `error {message}`.
 *
 * Segments are not always closed by an endpoint: a `TranscriptText` whose text
 * neither extends nor shortens the previous one starts a new segment, so the
 * previous one is committed first or it would be overwritten and lost.
 */
import { getClaudeCodeUserAgent } from "@rabid/ai/providers/claude-code-fingerprint";
import { DEFAULT_CLAUDE_API_BASE_URL } from "@rabid/ai/usage/claude-api";
import { logger } from "@rabid/utils";
import type { SttStreamHandle, SttStreamOptions } from "./asr-client";
import { floatToPcm16 } from "./wav";

export const CLAUDE_VOICE_STREAM_PATH = "/api/ws/speech_to_text/voice_stream";

const KEEPALIVE_MESSAGE = '{"type":"KeepAlive"}';
const CLOSE_STREAM_MESSAGE = '{"type":"CloseStream"}';
const KEEPALIVE_INTERVAL_MS = 8_000;
/** After CloseStream: resolve when nothing at all arrives for this long (the server had nothing left). */
const FINALIZE_NO_DATA_MS = 1_500;
/** After CloseStream: last-resort cap when the socket hangs. */
const FINALIZE_SAFETY_MS = 5_000;
/** Audio held while the upgrade completes (~2 s observed); 30 s of PCM16 caps a stalled connect. */
const MAX_PENDING_BYTES = 30 * 16_000 * 2;

export interface ClaudeVoiceStreamOptions extends SttStreamOptions {
	/** Claude.ai OAuth access token (`sk-ant-oat…`). */
	accessToken: string;
	/** HTTPS API root; defaults to `https://api.anthropic.com`. */
	baseUrl?: string;
	/** A failure before {@link SttStreamHandle.stop}: the stream is dead and stops accepting audio. */
	onError?: (message: string) => void;
}

/** Build the `voice_stream` URL for `baseUrl` (http(s) is mapped to ws(s)). */
export function claudeVoiceStreamUrl(baseUrl: string, language: string | undefined): string {
	const params = new URLSearchParams({
		encoding: "linear16",
		sample_rate: "16000",
		channels: "1",
		endpointing_ms: "300",
		utterance_end_ms: "1000",
		language: language || "en",
	});
	const root = baseUrl.replace(/\/+$/, "").replace(/^http/, "ws");
	return `${root}${CLAUDE_VOICE_STREAM_PATH}?${params}`;
}

function decodeFrame(data: unknown): string | undefined {
	if (typeof data === "string") return data;
	if (data instanceof ArrayBuffer) return new TextDecoder().decode(data);
	return undefined;
}

/** Open a Claude dictation stream. Audio pushed before the socket opens is buffered and flushed on open. */
export function startClaudeVoiceStream(options: ClaudeVoiceStreamOptions): SttStreamHandle {
	const url = claudeVoiceStreamUrl(options.baseUrl ?? DEFAULT_CLAUDE_API_BASE_URL, options.language);
	const socket = new WebSocket(url, {
		headers: {
			Authorization: `Bearer ${options.accessToken}`,
			"User-Agent": getClaudeCodeUserAgent(),
			"x-app": "cli",
		},
	});
	socket.binaryType = "arraybuffer";

	const segments: string[] = [];
	let interim = "";
	let pending: Uint8Array[] = [];
	let pendingBytes = 0;
	let keepalive: NodeJS.Timeout | undefined;
	/** stop() began: audio is refused, errors are no longer reported, the transcript so far is the result. */
	let finalizing = false;
	/** CloseStream went out: the next endpoint is the server's final flush. */
	let closeSent = false;
	let cancelled = false;
	let failure: string | undefined;
	/** The pending stop(): resolve it now, or (re)start / clear its post-CloseStream no-data clock. */
	let stopping: { settle: () => void; armNoData: () => void; disarmNoData: () => void } | undefined;
	let stopResult: Promise<string> | undefined;

	const commit = (text: string) => {
		segments.push(text);
		options.onSegment?.(text, segments.length - 1);
	};
	const promoteInterim = () => {
		if (!interim) return;
		const text = interim;
		interim = "";
		commit(text);
	};
	const closeSocket = () => {
		clearInterval(keepalive);
		keepalive = undefined;
		pending = [];
		pendingBytes = 0;
		if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close(1000);
	};
	const fail = (message: string) => {
		if (finalizing || cancelled || failure !== undefined) return;
		failure = message;
		logger.warn("stt: Claude voice stream failed", { error: message });
		closeSocket();
		options.onError?.(message);
	};
	const sendCloseStream = () => {
		if (closeSent || socket.readyState !== WebSocket.OPEN) return;
		closeSent = true;
		socket.send(CLOSE_STREAM_MESSAGE);
		stopping?.armNoData();
	};

	socket.addEventListener("open", () => {
		if (cancelled || failure !== undefined) return;
		socket.send(KEEPALIVE_MESSAGE);
		keepalive = setInterval(() => {
			if (socket.readyState === WebSocket.OPEN) socket.send(KEEPALIVE_MESSAGE);
		}, KEEPALIVE_INTERVAL_MS);
		for (const chunk of pending) socket.send(chunk);
		pending = [];
		pendingBytes = 0;
		if (finalizing) sendCloseStream();
	});

	socket.addEventListener("message", event => {
		const text = decodeFrame(event.data);
		if (text === undefined || cancelled) return;
		let message: { type?: unknown; data?: unknown; description?: unknown; error_code?: unknown; message?: unknown };
		try {
			message = JSON.parse(text);
		} catch {
			return;
		}
		switch (message.type) {
			case "TranscriptText": {
				// A real flush is still arriving; do not cut it off at the no-data mark.
				if (closeSent) stopping?.disarmNoData();
				const transcript = typeof message.data === "string" ? message.data : "";
				if (!transcript) return;
				const previous = interim.trimStart();
				const next = transcript.trimStart();
				if (previous && next && !next.startsWith(previous) && !previous.startsWith(next)) promoteInterim();
				interim = transcript;
				options.onPartial?.(transcript);
				return;
			}
			case "TranscriptEndpoint":
				promoteInterim();
				if (closeSent) stopping?.settle();
				return;
			case "TranscriptError":
				fail(
					typeof message.description === "string"
						? message.description
						: typeof message.error_code === "string"
							? message.error_code
							: "Claude transcription error",
				);
				return;
			case "error":
				fail(typeof message.message === "string" ? message.message : "Claude voice service error");
				return;
		}
	});

	socket.addEventListener("error", () => {
		fail("Claude voice connection failed. Check your Claude.ai login (/login).");
	});

	socket.addEventListener("close", event => {
		clearInterval(keepalive);
		keepalive = undefined;
		if (cancelled) return;
		promoteInterim();
		stopping?.settle();
		// Any close before stop() is a lost connection, whatever the code.
		fail(`Claude voice connection closed (code ${event.code}${event.reason ? `: ${event.reason}` : ""})`);
	});

	const handle: SttStreamHandle = {
		pushAudio(audio) {
			if (finalizing || cancelled || failure !== undefined || audio.length === 0) return;
			const pcm = floatToPcm16(audio);
			const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
			if (socket.readyState === WebSocket.OPEN) {
				socket.send(bytes);
			} else if (
				socket.readyState === WebSocket.CONNECTING &&
				pendingBytes + bytes.byteLength <= MAX_PENDING_BYTES
			) {
				pending.push(bytes);
				pendingBytes += bytes.byteLength;
			}
		},
		stop() {
			stopResult ??= new Promise<string>((resolve, reject) => {
				finalizing = true;
				const complete = () => {
					if (cancelled) {
						resolve("");
						return;
					}
					promoteInterim();
					closeSocket();
					const text = segments.join(" ");
					if (failure !== undefined && !text) reject(new Error(failure));
					else resolve(text);
				};
				if (cancelled || failure !== undefined || socket.readyState >= WebSocket.CLOSING) {
					complete();
					return;
				}
				let noData: NodeJS.Timeout | undefined;
				// A connect still in flight gets its own allowance before the post-CloseStream cap.
				const safety = setTimeout(
					() => settle(),
					socket.readyState === WebSocket.OPEN ? FINALIZE_SAFETY_MS : FINALIZE_SAFETY_MS * 2,
				);
				const settle = () => {
					clearTimeout(safety);
					clearTimeout(noData);
					stopping = undefined;
					complete();
				};
				stopping = {
					settle,
					armNoData: () => {
						clearTimeout(noData);
						noData = setTimeout(settle, FINALIZE_NO_DATA_MS);
					},
					disarmNoData: () => clearTimeout(noData),
				};
				sendCloseStream();
			});
			return stopResult;
		},
		cancel() {
			if (cancelled) return;
			cancelled = true;
			closeSocket();
			stopping?.settle();
		},
	};

	if (options.signal) {
		if (options.signal.aborted) handle.cancel();
		else options.signal.addEventListener("abort", () => handle.cancel(), { once: true });
	}
	return handle;
}
