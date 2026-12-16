/**
 * Synthetic GPU coil whine that chirps while the model streams tokens.
 *
 * Real coil whine is inductor windings vibrating under load pulses: a high,
 * tonal, slightly gritty buzz that only sounds while the GPU works, louder with
 * load, and wavering in pitch as the load shifts. Each streamed delta here is one
 * load pulse: a short burst of a harmonic-rich tone with a rough buzz on it, its
 * pitch nudged randomly per burst and drifting slowly over the stream.
 */
import { createStreamingPlayer, type StreamingAudioPlayer } from "./streaming-player";

const SAMPLE_RATE = 48_000;
const BASE_HZ = 4_200;
/** Per-burst random detune (±1.5 %) and slow drift bound (±3 %): the "slight pitch variations". */
const JITTER = 0.015;
const DRIFT_MAX = 0.03;
const BUZZ_HZ = 150;
const GAIN = 0.03;
const MIN_BURST_MS = 3;
const MAX_BURST_MS = 10;
/** Never queue more than this much audio ahead, so the whine stays in step with the stream. */
const MAX_AHEAD_MS = 100;

/** One burst of whine: harmonic tone × square buzz + grit, with 2 ms fades so bursts never click. */
export function synthWhine(samples: number, hz: number, random: () => number = Math.random): Float32Array {
	const out = new Float32Array(samples);
	const fade = Math.min(Math.floor(SAMPLE_RATE * 0.002), Math.floor(samples / 2));
	const w = (2 * Math.PI * hz) / SAMPLE_RATE;
	const wb = (2 * Math.PI * BUZZ_HZ) / SAMPLE_RATE;
	for (let i = 0; i < samples; i++) {
		const tone = Math.sin(w * i) + 0.45 * Math.sin(2 * w * i) + 0.2 * Math.sin(3 * w * i);
		const buzz = Math.sin(wb * i) >= 0 ? 1 : 0.6;
		const grit = (random() * 2 - 1) * 0.15;
		const env = Math.min(1, i / fade, (samples - 1 - i) / fade);
		out[i] = ((tone / 1.65) * buzz + grit) * env;
	}
	return out;
}

export class CoilWhine {
	#player: StreamingAudioPlayer | null = null;
	#drift = 0;
	#lastPulse = 0;
	#queuedUntil = 0;

	readonly #createPlayer: () => StreamingAudioPlayer;
	readonly #now: () => number;
	readonly #random: () => number;

	constructor(
		createPlayer: () => StreamingAudioPlayer = createStreamingPlayer,
		now: () => number = () => performance.now(),
		random: () => number = Math.random,
	) {
		this.#createPlayer = createPlayer;
		this.#now = now;
		this.#random = random;
	}

	/** One token-ish load pulse. Burst length follows the gap since the last pulse. */
	pulse(): void {
		const now = this.#now();
		if (this.#queuedUntil - now > MAX_AHEAD_MS) return;
		const ms = Math.min(MAX_BURST_MS, Math.max(MIN_BURST_MS, now - this.#lastPulse));
		this.#lastPulse = now;
		this.#queuedUntil = Math.max(now, this.#queuedUntil) + ms;

		this.#drift = Math.max(-DRIFT_MAX, Math.min(DRIFT_MAX, this.#drift + (this.#random() * 2 - 1) * 0.004));
		const hz = BASE_HZ * (1 + this.#drift + (this.#random() * 2 - 1) * JITTER);

		if (!this.#player) {
			this.#player = this.#createPlayer();
			this.#player.start(SAMPLE_RATE);
			this.#player.setGain(GAIN);
		}
		this.#player.write(synthWhine(Math.round((SAMPLE_RATE * ms) / 1000), hz, this.#random));
	}

	/** Release the speaker (setting turned off, or teardown). */
	stop(): void {
		this.#player?.stop();
		this.#player = null;
		this.#queuedUntil = 0;
	}
}

export const coilWhine = new CoilWhine();
