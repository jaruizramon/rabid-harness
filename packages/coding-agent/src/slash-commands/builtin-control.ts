import { isAnthropicOAuthToken } from "@rabid/catalog/utils";
import { runPauseScreen } from "@rabid/tui/overlays/pause-screen";
import type { Settings } from "../config/settings";
import { cfgCaibiEnabled } from "../rabid/settings";
import type { AgentSession } from "../session/agent-session";
import { cfgSttEnabled, cfgSttProvider, STT_PROVIDER_VALUES, type SttProvider } from "../stt/settings";
import { coilWhine } from "../tts/coil-whine";
import { cfgCoilWhine } from "../tts/settings";
import { clearSubmittedText } from "./helpers/draft";
import { shutdownHandlerTui } from "./builtin-lifecycle";
import { commandConsumed, errorMessage, usage } from "./helpers/parse";
import type { SlashCommandSpec } from "./types";

const CAIBI_USAGE = "Usage: /caibi [on|off|status]";

/** Applies a `/caibi` argument; `undefined` for an unknown one. */
function applyCaibiCommand(settings: Settings, args: string): string | undefined {
	const arg = args.trim().toLowerCase();
	if (arg === "status") return `CAIBI watchdog is ${cfgCaibiEnabled.get(settings) ? "on" : "off"}.`;
	if (arg !== "" && arg !== "toggle" && arg !== "on" && arg !== "off") return undefined;
	const enabled = arg === "on" || (arg !== "off" && !cfgCaibiEnabled.get(settings));
	cfgCaibiEnabled.set(settings, enabled);
	return enabled
		? "CAIBI watchdog on: every 30s it checks for loops and stalls with open todos and slaps the agent back on track."
		: "CAIBI watchdog off.";
}

const WHINE_USAGE = "Usage: /whine [on|off|status]";

/** Applies a `/whine` argument (persists `speech.coilWhine`); `undefined` for an unknown one. */
function applyWhineCommand(settings: Settings, args: string): string | undefined {
	const arg = args.trim().toLowerCase();
	if (arg === "status") return `Coil whine is ${cfgCoilWhine.get(settings) ? "on" : "off"}.`;
	if (arg !== "" && arg !== "toggle" && arg !== "on" && arg !== "off") return undefined;
	const enabled = arg === "on" || (arg !== "off" && !cfgCoilWhine.get(settings));
	cfgCoilWhine.set(settings, enabled);
	if (!enabled) coilWhine.stop();
	return enabled ? "Coil whine on: the speakers whine while tokens stream." : "Coil whine off.";
}

const VOICE_USAGE = `Usage: /voice [on|off|status|${STT_PROVIDER_VALUES.join("|")}]`;

const VOICE_ENGINE_LABEL: Record<SttProvider, string> = {
	auto: "auto (dictation model role)",
	local: "local (on-device)",
	cloud: "cloud (transcription API)",
	claude: "Claude (Anthropic voice_stream)",
};

function isSttProvider(value: string): value is SttProvider {
	return (STT_PROVIDER_VALUES as readonly string[]).includes(value);
}

/** Why the Claude engine cannot run with the session's credentials, if it cannot. */
async function claudeVoiceCredentialProblem(session: AgentSession): Promise<string | undefined> {
	let token: string | undefined;
	try {
		token = await session.modelRegistry.getApiKeyForProvider("anthropic", session.sessionId);
	} catch {
		token = undefined;
	}
	if (token && isAnthropicOAuthToken(token)) return undefined;
	return token
		? "Claude dictation needs a Claude.ai subscription login, not an API key: run /login anthropic."
		: "Claude dictation needs a Claude.ai login: run /login anthropic.";
}

/**
 * `/voice [on|off|status|auto|local|cloud|claude]`: bare toggles speech-to-text
 * (`stt.enabled`); an engine name selects `stt.provider` and turns it on. Both persist.
 */
async function applyVoiceCommand(session: AgentSession, settings: Settings, args: string): Promise<string | undefined> {
	const arg = args.trim().toLowerCase();
	const describe = () =>
		`Speech-to-text is ${cfgSttEnabled.get(settings) ? "on" : "off"} · engine: ${VOICE_ENGINE_LABEL[cfgSttProvider.get(settings)]}.`;
	if (arg === "status") return describe();
	let enabled: boolean;
	if (isSttProvider(arg)) {
		cfgSttProvider.set(settings, arg);
		enabled = true;
	} else if (arg === "" || arg === "toggle" || arg === "on" || arg === "off") {
		enabled = arg === "on" || (arg !== "off" && !cfgSttEnabled.get(settings));
	} else {
		return undefined;
	}
	cfgSttEnabled.set(settings, enabled);
	if (!enabled) return "Speech-to-text off.";
	const parts = [
		`Speech-to-text on · engine: ${VOICE_ENGINE_LABEL[cfgSttProvider.get(settings)]}. Hold the push-to-talk key (space by default) to talk.`,
	];
	if (cfgSttProvider.get(settings) === "claude") {
		const problem = await claudeVoiceCredentialProblem(session);
		if (problem) parts.push(problem);
	}
	return parts.join(" ");
}

export const BUILTIN_CONTROL_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "redraw",
		icon: "restart",
		description: "Rebuild the screen and terminal scrollback from the conversation",
		handle: async (_command, runtime) => {
			await runtime.output("Redraw is only available in the interactive terminal.");
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			// A client that attached after the history was written (screen/tmux, the web
			// terminal, a reconnected browser) has an empty terminal buffer. This is the
			// same destructive replay a theme swap uses outside a multiplexer: erase the
			// terminal history and re-emit the conversation, so scrolling works again.
			runtime.ctx.ui.requestRender(true, { clearScrollback: true });
			return commandConsumed();
		},
	},
	{
		name: "force",
		icon: "hammer",
		description: "Force next turn to use a specific tool",
		aliases: ["force:"],
		inlineHint: "<tool-name> [prompt]",
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const count = runtime.ctx.session.getActiveToolNames().length;
			return count === 0 ? "Force: no active tools" : `Force: ${count} active tools`;
		},
		handle: async (command, runtime) => {
			const spaceIdx = command.args.indexOf(" ");
			const toolName = spaceIdx === -1 ? command.args : command.args.slice(0, spaceIdx);
			const prompt = spaceIdx === -1 ? "" : command.args.slice(spaceIdx + 1).trim();
			if (!toolName) return usage("Usage: /force:<tool-name> [prompt]", runtime);
			try {
				runtime.session.setForcedToolChoice(toolName);
			} catch (err) {
				return usage(errorMessage(err), runtime);
			}
			await runtime.output(`Next turn forced to use ${toolName}.`);
			return prompt ? { prompt } : commandConsumed();
		},
		handleTui: (command, runtime) => {
			const spaceIdx = command.args.indexOf(" ");
			const toolName = spaceIdx === -1 ? command.args : command.args.slice(0, spaceIdx);
			const prompt = spaceIdx === -1 ? "" : command.args.slice(spaceIdx + 1).trim();

			if (!toolName) {
				runtime.ctx.showError("Usage: /force:<tool-name> [prompt]");
				clearSubmittedText(runtime);
				return;
			}

			try {
				runtime.ctx.session.setForcedToolChoice(toolName);
				runtime.ctx.showStatus(`Next turn forced to use ${toolName}.`);
			} catch (error) {
				runtime.ctx.showError(errorMessage(error));
				clearSubmittedText(runtime);
				return;
			}

			clearSubmittedText(runtime);

			// If a prompt was provided, pass it through as input
			if (prompt) return { prompt };
		},
	},
	{
		name: "voice",
		icon: "voice",
		description: "Toggle speech-to-text dictation or pick its engine (local, cloud, Claude)",
		acpInputHint: `[on|off|status|${STT_PROVIDER_VALUES.join("|")}]`,
		subcommands: [
			{ name: "on", description: "Enable dictation" },
			{ name: "off", description: "Disable dictation" },
			{ name: "status", description: "Show dictation state and engine" },
			{ name: "auto", description: "Engine: follow the dictation model role" },
			{ name: "local", description: "Engine: on-device model (audio stays local)" },
			{ name: "cloud", description: "Engine: OpenAI-compatible transcription API" },
			{ name: "claude", description: "Engine: Anthropic voice_stream (Claude.ai login)" },
		],
		subcommandOptional: true,
		allowArgs: true,
		getTuiAutocompleteDescription: runtime =>
			`Dictation: ${cfgSttEnabled.get(runtime.ctx.settings) ? "on" : "off"} · ${cfgSttProvider.get(runtime.ctx.settings)}`,
		handle: async (command, runtime) => {
			const output = await applyVoiceCommand(runtime.session, runtime.settings, command.args);
			if (!output) return usage(VOICE_USAGE, runtime);
			await runtime.output(output);
			return commandConsumed();
		},
	},
	{
		name: "caibi",
		icon: "hammer",
		description: "Toggle the CAIBI watchdog that slaps a looping or stalled agent",
		acpInputHint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "Enable the watchdog" },
			{ name: "off", description: "Disable the watchdog" },
			{ name: "status", description: "Show whether the watchdog is on" },
		],
		subcommandOptional: true,
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => `CAIBI: ${cfgCaibiEnabled.get(runtime.ctx.settings) ? "on" : "off"}`,
		handle: async (command, runtime) => {
			const output = applyCaibiCommand(runtime.settings, command.args);
			if (!output) return usage(CAIBI_USAGE, runtime);
			await runtime.output(output);
			return commandConsumed();
		},
	},
	{
		name: "whine",
		icon: "voice",
		description: "Toggle the synthetic GPU coil whine played while tokens stream",
		acpInputHint: "[on|off|status]",
		subcommands: [
			{ name: "on", description: "Enable the coil whine" },
			{ name: "off", description: "Disable the coil whine" },
			{ name: "status", description: "Show whether the coil whine is on" },
		],
		subcommandOptional: true,
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => `Whine: ${cfgCoilWhine.get(runtime.ctx.settings) ? "on" : "off"}`,
		handle: async (command, runtime) => {
			const output = applyWhineCommand(runtime.settings, command.args);
			if (!output) return usage(WHINE_USAGE, runtime);
			await runtime.output(output);
			return commandConsumed();
		},
	},
	{
		name: "live",
		icon: "voice",
		description: "Start Codex-backed realtime voice mode",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleLiveCommand();
		},
	},
	{
		name: "record",
		icon: "export",
		description: "Start or stop recording this screen to a replayable file (rabid play)",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.toggleRecording();
		},
	},
	{
		name: "pause",
		icon: "pause",
		description: "Freeze all agents (main, subagents, advisor) until resumed",
		handleTui: async (_command, runtime) => {
			clearSubmittedText(runtime);
			await runPauseScreen(runtime.ctx);
		},
	},
	{
		name: "quit",
		aliases: ["q"],
		icon: "power",
		description: "Quit the application",
		handleTui: shutdownHandlerTui,
	},
];
