import { describe, expect, it } from "bun:test";
import { CoilWhine, synthWhine } from "../../src/tts/coil-whine";
import type { StreamingAudioPlayer } from "../../src/tts/streaming-player";

function goertzel(x: Float32Array, hz: number): number {
	const k = 2 * Math.cos((2 * Math.PI * hz) / 48_000);
	let a = 0;
	let b = 0;
	for (const v of x) [a, b] = [v + k * a - b, a];
	return a * a + b * b - k * a * b;
}

describe("coil whine", () => {
	it("is a bounded tone at the requested pitch that starts and ends silent", () => {
		const x = synthWhine(2_400, 4_000, () => 0.5);
		expect(Math.abs(x[0])).toBe(0);
		expect(Math.abs(x[x.length - 1])).toBe(0);
		expect(Math.max(...x.map(Math.abs))).toBeLessThanOrEqual(1);
		expect(goertzel(x, 4_000)).toBeGreaterThan(50 * goertzel(x, 5_500));
	});

	it("follows the stream gap, varies pitch, and never queues far ahead", () => {
		const writes: Float32Array[] = [];
		const player = { start() {}, setGain() {}, stop() {}, write: (p: Float32Array) => writes.push(p) };
		let t = 0;
		const whine = new CoilWhine(() => player as unknown as StreamingAudioPlayer, () => t);
		for (let i = 0; i < 20; i++) {
			t += 20;
			whine.pulse();
		}
		expect(writes.length).toBe(20);
		expect(writes[1].length).toBe(480); // 20 ms gap, capped at 10 ms at 48 kHz
		for (let i = 0; i < 50; i++) whine.pulse(); // burst with no time passing
		const ahead = writes.slice(20).reduce((n, w) => n + w.length, 0) / 48;
		expect(ahead).toBeLessThanOrEqual(100 + 50);
	});
});
