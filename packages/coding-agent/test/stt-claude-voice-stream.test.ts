import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { getBundledModel } from "@rabid/catalog/models";
import type { Model } from "@rabid/catalog/types";
import { Settings, settings } from "@rabid/coding-agent/config/settings";
import * as asrClient from "@rabid/coding-agent/stt/asr-client";
import * as claudeVoice from "@rabid/coding-agent/stt/claude-voice-stream";
import * as downloader from "@rabid/coding-agent/stt/downloader";
import { cfgSttProvider, cfgSttSubmitTrigger } from "@rabid/coding-agent/stt/settings";
import { STTController } from "@rabid/coding-agent/stt/stt-controller";
import type { ServerWebSocket } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

interface Upgrade {
	url: URL;
	authorization: string | null;
}

/** A local stand-in for `voice_stream` that records frames and lets the test speak for the server. */
function startVoiceServer(options: { reject?: number } = {}) {
	const frames: (string | Uint8Array)[] = [];
	const upgrades: Upgrade[] = [];
	const opened = Promise.withResolvers<ServerWebSocket<undefined>>();
	let onFrame: (() => void) | undefined;
	const server = Bun.serve({
		port: 0,
		fetch(request, srv) {
			if (options.reject) return new Response("nope", { status: options.reject });
			upgrades.push({ url: new URL(request.url), authorization: request.headers.get("authorization") });
			return srv.upgrade(request) ? undefined : new Response("upgrade failed", { status: 500 });
		},
		websocket: {
			open: ws => opened.resolve(ws),
			message(_ws, message) {
				frames.push(typeof message === "string" ? message : new Uint8Array(message));
				onFrame?.();
			},
		},
	});
	const waitForFrames = async (count: number) => {
		while (frames.length < count) {
			const next = Promise.withResolvers<void>();
			onFrame = next.resolve;
			await next.promise;
		}
	};
	return {
		server,
		frames,
		upgrades,
		opened: opened.promise,
		waitForFrames,
		baseUrl: `http://127.0.0.1:${server.port}`,
	};
}

/** An `onError` spy plus a promise of its first call. */
function errorSpy() {
	const reported = Promise.withResolvers<string>();
	return { onError: vi.fn((message: string) => reported.resolve(message)), reported: reported.promise };
}

describe("startClaudeVoiceStream", () => {
	let voice: ReturnType<typeof startVoiceServer> | undefined;

	afterEach(() => {
		voice?.server.stop(true);
		voice = undefined;
	});

	it("flushes audio captured before the upgrade, commits replaced segments, and resolves on the final endpoint", async () => {
		voice = startVoiceServer();
		const partials: string[] = [];
		const thirdPartial = Promise.withResolvers<void>();
		const segments: string[] = [];
		const onError = vi.fn();
		const stream = claudeVoice.startClaudeVoiceStream({
			accessToken: "sk-ant-oat-test",
			baseUrl: voice.baseUrl,
			language: "de",
			onPartial: text => {
				if (partials.push(text) === 3) thirdPartial.resolve();
			},
			onSegment: text => segments.push(text),
			onError,
		});
		// Spoken while the socket is still connecting: must not be lost.
		stream.pushAudio(new Float32Array([0.5, -0.5]));
		const ws = await voice.opened;
		await voice.waitForFrames(2);

		ws.send(JSON.stringify({ type: "TranscriptText", data: "hello" }));
		ws.send(JSON.stringify({ type: "TranscriptText", data: "hello world" }));
		// Neither extends nor shortens the previous text: a new segment, so "hello world" is final.
		ws.send(JSON.stringify({ type: "TranscriptText", data: "next thing" }));
		await thirdPartial.promise;

		const stopped = stream.stop();
		await voice.waitForFrames(3);
		ws.send(JSON.stringify({ type: "TranscriptText", data: "next thing done" }));
		ws.send(JSON.stringify({ type: "TranscriptEndpoint" }));

		expect(await stopped).toBe("hello world next thing done");
		expect(segments).toEqual(["hello world", "next thing done"]);
		expect(onError).not.toHaveBeenCalled();

		const [upgrade] = voice.upgrades;
		expect(upgrade?.url.pathname).toBe(claudeVoice.CLAUDE_VOICE_STREAM_PATH);
		expect(Object.fromEntries(upgrade!.url.searchParams)).toMatchObject({
			encoding: "linear16",
			sample_rate: "16000",
			channels: "1",
			language: "de",
		});
		expect(upgrade?.authorization).toBe("Bearer sk-ant-oat-test");
		expect(voice.frames[0]).toBe('{"type":"KeepAlive"}');
		const pcm = voice.frames[1];
		if (!(pcm instanceof Uint8Array)) throw new Error("expected a binary PCM frame");
		expect(Array.from(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2))).toEqual([16383, -16384]);
		expect(voice.frames[2]).toBe('{"type":"CloseStream"}');
	});

	it("reports a server transcription error while recording and rejects stop when nothing was transcribed", async () => {
		voice = startVoiceServer();
		const { onError, reported } = errorSpy();
		const stream = claudeVoice.startClaudeVoiceStream({
			accessToken: "sk-ant-oat-test",
			baseUrl: voice.baseUrl,
			onError,
		});
		const ws = await voice.opened;
		ws.send(JSON.stringify({ type: "TranscriptError", error_code: "bad_audio", description: "audio rejected" }));

		expect(await reported).toBe("audio rejected");
		await expect(stream.stop()).rejects.toThrow("audio rejected");
	});

	it("reports a rejected upgrade", async () => {
		voice = startVoiceServer({ reject: 401 });
		const { onError, reported } = errorSpy();
		claudeVoice.startClaudeVoiceStream({ accessToken: "sk-ant-oat-stale", baseUrl: voice.baseUrl, onError });
		expect(await reported).toContain("Claude voice connection");
		expect(onError).toHaveBeenCalledTimes(1);
	});
});

function registryFor(models: Model[], key: string) {
	return {
		getError: () => undefined,
		getAvailable: () => models,
		getAll: () => models,
		resolver: vi.fn(() => vi.fn().mockResolvedValue(key)),
	};
}

function makeEditor() {
	return {
		setVolatileText: vi.fn(),
		clearVolatileText: vi.fn(),
		commitVolatileText: vi.fn(),
		submit: vi.fn(),
		deleteBeforeCursor: vi.fn(),
	};
}

function makeOptions() {
	return { showWarning: vi.fn(), showStatus: vi.fn(), onStateChange: vi.fn() };
}

describe("STTController engine selection (stt.provider)", () => {
	let state: SettingsTestState | undefined;
	let controller: STTController | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		await Settings.init({ inMemory: true });
		cfgSttSubmitTrigger.set(settings, "never");
	});

	afterEach(() => {
		controller?.dispose();
		controller = undefined;
		vi.restoreAllMocks();
		restoreSettingsTestState(state);
	});

	it("keeps dictation on-device when the engine is local, even with a cloud dictation role", async () => {
		const cloud = getBundledModel("openai", "whisper-1");
		settings.setModelRole("dictation", "openai/whisper-1");
		cfgSttProvider.set(settings, "local");
		vi.spyOn(downloader, "isSttModelCached").mockResolvedValue(true);
		vi.spyOn(downloader, "downloadSttModel").mockResolvedValue(undefined);
		const startStream = vi
			.spyOn(asrClient.sttClient, "startStream")
			.mockReturnValue({ pushAudio: vi.fn(), stop: vi.fn().mockResolvedValue("local"), cancel: vi.fn() });
		controller = new STTController(() => ({ stop: vi.fn() }), {
			settings,
			registry: registryFor([cloud], "cloud-key"),
		});

		await controller.toggle(makeEditor(), makeOptions());
		await controller.toggle(makeEditor(), makeOptions());

		expect(startStream).toHaveBeenCalledWith("parakeet-tdt-0.6b-v3", expect.anything());
	});

	it("refuses the Claude engine with an API key and never opens the microphone", async () => {
		cfgSttProvider.set(settings, "claude");
		const anthropic = getBundledModel("anthropic", "claude-sonnet-4-5");
		const capture = vi.fn(() => ({ stop: vi.fn() }));
		const open = vi.spyOn(claudeVoice, "startClaudeVoiceStream");
		controller = new STTController(capture, { settings, registry: registryFor([anthropic], "sk-ant-api03-key") });
		const options = makeOptions();

		await controller.toggle(makeEditor(), options);

		expect(options.showWarning).toHaveBeenCalledWith(expect.stringContaining("Claude.ai subscription login"));
		expect(capture).not.toHaveBeenCalled();
		expect(open).not.toHaveBeenCalled();
		expect(controller.state).toBe("idle");
	});

	it("streams through Claude with the OAuth bearer and drops the capture when the stream dies", async () => {
		cfgSttProvider.set(settings, "claude");
		const anthropic = getBundledModel("anthropic", "claude-sonnet-4-5");
		let onError: ((message: string) => void) | undefined;
		const pushAudio = vi.fn();
		const open = vi.spyOn(claudeVoice, "startClaudeVoiceStream").mockImplementation(options => {
			onError = options.onError;
			return { pushAudio, stop: vi.fn().mockResolvedValue(""), cancel: vi.fn() };
		});
		let onAudio: ((error: Error | null, samples: Float32Array) => void) | undefined;
		const stopCapture = vi.fn();
		controller = new STTController(
			callback => {
				onAudio = callback;
				return { stop: stopCapture };
			},
			{ settings, registry: registryFor([anthropic], "sk-ant-oat01-token") },
		);
		const options = makeOptions();

		await controller.toggle(makeEditor(), options);
		const samples = new Float32Array([0.2]);
		onAudio?.(null, samples);

		expect(open).toHaveBeenCalledWith(expect.objectContaining({ accessToken: "sk-ant-oat01-token" }));
		expect(pushAudio).toHaveBeenCalledWith(samples);
		expect(controller.state).toBe("recording");

		onError?.("Claude voice connection closed (code 1006)");
		expect(stopCapture).toHaveBeenCalledTimes(1);
		expect(controller.state).toBe("idle");
		expect(options.showWarning).toHaveBeenCalledWith("Claude voice connection closed (code 1006)");
	});
});
