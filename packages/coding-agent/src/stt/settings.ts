/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";
import { STT_SUBMIT_TRIGGER_OPTIONS, STT_SUBMIT_TRIGGER_VALUES } from "./submit-trigger";

// Speech-to-text
export const cfgSttEnabled = register({
	id: "stt.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "interaction",
		group: "Speech",
		label: "Speech-to-Text",
		description: "Enable speech-to-text input via microphone",
	},
});

export const STT_PROVIDER_VALUES = ["auto", "local", "cloud", "claude"] as const;
export type SttProvider = (typeof STT_PROVIDER_VALUES)[number];

export const cfgSttProvider = register({
	id: "stt.provider",
	type: "enum",
	values: STT_PROVIDER_VALUES,
	default: "auto",
	ui: {
		tab: "interaction",
		group: "Speech",
		label: "Speech-to-Text Engine",
		description: "Where dictation is transcribed. Switch with /voice <engine>.",
		options: [
			{ value: "auto", label: "Auto", description: "Follow the dictation model role (modelRoles.dictation)." },
			{
				value: "local",
				label: "Local",
				description: "On-device model (Parakeet/Whisper); audio never leaves the machine.",
			},
			{
				value: "cloud",
				label: "Cloud",
				description: "OpenAI-compatible transcription API from the dictation role (e.g. openai/whisper-1).",
			},
			{
				value: "claude",
				label: "Claude",
				description:
					"Anthropic's streaming dictation service, as used by Claude Code /voice. Needs a Claude.ai login.",
			},
		],
	},
});

export const cfgSttLanguage = register({ id: "stt.language", type: "string", default: "en" });

export const cfgSttSubmitTrigger = register({
	id: "stt.submitTrigger",
	type: "enum",
	values: STT_SUBMIT_TRIGGER_VALUES,
	default: "never",
	ui: {
		tab: "interaction",
		group: "Speech",
		label: "Speech-to-Text Submit Trigger",
		description:
			"Choose when speech dictation automatically submits: Never, Release (2+ words), Release with complete sentence, or When I Say Submit.",
		options: STT_SUBMIT_TRIGGER_OPTIONS,
	},
});
