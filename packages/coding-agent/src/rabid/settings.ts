/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

/** CAIBI ("can I bitch slap it?") watchdog: periodic stuck-agent detection and correctives. */
export const cfgCaibiEnabled = register({
	id: "caibi.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "model",
		group: "Advisor",
		label: "CAIBI Watchdog",
		description:
			"Every 30s, check whether the agent is looping or stopped with open todos, and send it a corrective. Toggle with /caibi.",
	},
});
