/**
 * Minimal QR Code (model 2) encoder: byte mode, error-correction level L or M, versions 1-15.
 * Enough for a one-line URL so a phone can open `rabid web` by scanning the terminal.
 * Follows ISO/IEC 18004; the structure mirrors the public-domain Nayuki reference.
 */

export type QrLevel = "L" | "M";

const MAX_VERSION = 15;
// Index = version (entry 0 unused).
const ECC_PER_BLOCK: Record<QrLevel, number[]> = {
	L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22],
	M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24],
};
const NUM_BLOCKS: Record<QrLevel, number[]> = {
	L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6],
	M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10],
};
const FORMAT_BITS: Record<QrLevel, number> = { L: 1, M: 0 };

function rawDataModules(version: number): number {
	let result = (16 * version + 128) * version + 64;
	if (version >= 2) {
		const align = Math.floor(version / 7) + 2;
		result -= (25 * align - 10) * align - 55;
		if (version >= 7) result -= 36;
	}
	return result;
}

function dataCodewords(version: number, level: QrLevel): number {
	return Math.floor(rawDataModules(version) / 8) - ECC_PER_BLOCK[level][version]! * NUM_BLOCKS[level][version]!;
}

function gfMultiply(x: number, y: number): number {
	let z = 0;
	for (let i = 7; i >= 0; i--) {
		z = (z << 1) ^ ((z >>> 7) * 0x11d);
		z ^= ((y >>> i) & 1) * x;
	}
	return z;
}

function rsDivisor(degree: number): number[] {
	const result = Array.from({ length: degree }, () => 0);
	result[degree - 1] = 1;
	let root = 1;
	for (let i = 0; i < degree; i++) {
		for (let j = 0; j < degree; j++) {
			result[j] = gfMultiply(result[j]!, root);
			if (j + 1 < degree) result[j] = result[j]! ^ result[j + 1]!;
		}
		root = gfMultiply(root, 2);
	}
	return result;
}

function rsRemainder(data: number[], divisor: number[]): number[] {
	const result = Array.from({ length: divisor.length }, () => 0);
	for (const byte of data) {
		const factor = byte ^ result.shift()!;
		result.push(0);
		divisor.forEach((coef, i) => {
			result[i] = result[i]! ^ gfMultiply(coef, factor);
		});
	}
	return result;
}

function alignmentPositions(version: number): number[] {
	if (version === 1) return [];
	const count = Math.floor(version / 7) + 2;
	const step = Math.ceil((version * 8 + 8) / (count * 2 - 2) / 2) * 2;
	const out = [6];
	for (let pos = version * 4 + 10; out.length < count; pos -= step) out.splice(1, 0, pos);
	return out;
}

/** Encode `text` (UTF-8) and return the module matrix: `true` = dark. */
export function encodeQr(text: string, level: QrLevel = "M"): boolean[][] {
	const bytes = [...new TextEncoder().encode(text)];
	let version = 1;
	for (; version <= MAX_VERSION; version++) {
		const countBits = version < 10 ? 8 : 16;
		if (4 + countBits + bytes.length * 8 <= dataCodewords(version, level) * 8) break;
	}
	if (version > MAX_VERSION) throw new Error("text too long for the built-in QR encoder");

	// Bit stream: mode, length, payload, terminator, padding.
	const bits: number[] = [];
	const push = (value: number, len: number) => {
		for (let i = len - 1; i >= 0; i--) bits.push((value >>> i) & 1);
	};
	push(0b0100, 4);
	push(bytes.length, version < 10 ? 8 : 16);
	for (const b of bytes) push(b, 8);
	const capacityBits = dataCodewords(version, level) * 8;
	push(0, Math.min(4, capacityBits - bits.length));
	push(0, (8 - (bits.length % 8)) % 8);
	for (let pad = 0xec; bits.length < capacityBits; pad ^= 0xec ^ 0x11) push(pad, 8);
	const data: number[] = [];
	for (let i = 0; i < bits.length; i += 8) data.push(Number.parseInt(bits.slice(i, i + 8).join(""), 2));

	// Split into blocks, append Reed-Solomon codewords, interleave.
	const numBlocks = NUM_BLOCKS[level][version]!;
	const eccLen = ECC_PER_BLOCK[level][version]!;
	const rawCodewords = Math.floor(rawDataModules(version) / 8);
	const numShort = numBlocks - (rawCodewords % numBlocks);
	const shortLen = Math.floor(rawCodewords / numBlocks);
	const divisor = rsDivisor(eccLen);
	const blocks: number[][] = [];
	for (let i = 0, k = 0; i < numBlocks; i++) {
		const dat = data.slice(k, k + shortLen - eccLen + (i < numShort ? 0 : 1));
		k += dat.length;
		const ecc = rsRemainder(dat, divisor);
		if (i < numShort) dat.push(0);
		blocks.push([...dat, ...ecc]);
	}
	const codewords: number[] = [];
	for (let i = 0; i < blocks[0]!.length; i++) {
		blocks.forEach((block, j) => {
			if (i !== shortLen - eccLen || j >= numShort) codewords.push(block[i]!);
		});
	}

	// Matrix with function patterns.
	const size = version * 4 + 17;
	const modules: boolean[][] = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
	const isFunction: boolean[][] = Array.from({ length: size }, () => Array.from({ length: size }, () => false));
	const setFunction = (x: number, y: number, dark: boolean) => {
		modules[y]![x] = dark;
		isFunction[y]![x] = true;
	};
	for (let i = 0; i < size; i++) {
		setFunction(6, i, i % 2 === 0);
		setFunction(i, 6, i % 2 === 0);
	}
	const finder = (cx: number, cy: number) => {
		for (let dy = -4; dy <= 4; dy++) {
			for (let dx = -4; dx <= 4; dx++) {
				const dist = Math.max(Math.abs(dx), Math.abs(dy));
				const x = cx + dx;
				const y = cy + dy;
				if (x >= 0 && x < size && y >= 0 && y < size) setFunction(x, y, dist !== 2 && dist !== 4);
			}
		}
	};
	finder(3, 3);
	finder(size - 4, 3);
	finder(3, size - 4);
	const align = alignmentPositions(version);
	align.forEach((ax, i) => {
		align.forEach((ay, j) => {
			if ((i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)) return;
			for (let dy = -2; dy <= 2; dy++)
				for (let dx = -2; dx <= 2; dx++) setFunction(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
		});
	});
	const drawFormat = (mask: number) => {
		const formatData = (FORMAT_BITS[level] << 3) | mask;
		let rem = formatData;
		for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
		const fbits = ((formatData << 10) | rem) ^ 0x5412;
		const bit = (i: number) => ((fbits >>> i) & 1) !== 0;
		for (let i = 0; i <= 5; i++) setFunction(8, i, bit(i));
		setFunction(8, 7, bit(6));
		setFunction(8, 8, bit(7));
		setFunction(7, 8, bit(8));
		for (let i = 9; i < 15; i++) setFunction(14 - i, 8, bit(i));
		for (let i = 0; i < 8; i++) setFunction(size - 1 - i, 8, bit(i));
		for (let i = 8; i < 15; i++) setFunction(8, size - 15 + i, bit(i));
		setFunction(8, size - 8, true);
	};
	drawFormat(0); // reserve the area; redrawn with the chosen mask below
	if (version >= 7) {
		let rem = version;
		for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
		const vbits = (version << 12) | rem;
		for (let i = 0; i < 18; i++) {
			const dark = ((vbits >>> i) & 1) !== 0;
			const a = size - 11 + (i % 3);
			const b = Math.floor(i / 3);
			setFunction(a, b, dark);
			setFunction(b, a, dark);
		}
	}

	// Zig-zag placement of the data bits.
	let bitIndex = 0;
	for (let right = size - 1; right >= 1; right -= 2) {
		if (right === 6) right = 5;
		for (let vert = 0; vert < size; vert++) {
			for (let j = 0; j < 2; j++) {
				const x = right - j;
				const upward = ((right + 1) & 2) === 0;
				const y = upward ? size - 1 - vert : vert;
				if (!isFunction[y]![x] && bitIndex < codewords.length * 8) {
					modules[y]![x] = ((codewords[bitIndex >>> 3]! >>> (7 - (bitIndex & 7))) & 1) !== 0;
					bitIndex++;
				}
			}
		}
	}

	const applyMask = (mask: number) => {
		for (let y = 0; y < size; y++) {
			for (let x = 0; x < size; x++) {
				let invert: boolean;
				switch (mask) {
					case 0:
						invert = (x + y) % 2 === 0;
						break;
					case 1:
						invert = y % 2 === 0;
						break;
					case 2:
						invert = x % 3 === 0;
						break;
					case 3:
						invert = (x + y) % 3 === 0;
						break;
					case 4:
						invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
						break;
					case 5:
						invert = ((x * y) % 2) + ((x * y) % 3) === 0;
						break;
					case 6:
						invert = (((x * y) % 2) + ((x * y) % 3)) % 2 === 0;
						break;
					default:
						invert = (((x + y) % 2) + ((x * y) % 3)) % 2 === 0;
				}
				if (!isFunction[y]![x] && invert) modules[y]![x] = !modules[y]![x];
			}
		}
	};

	let best = 0;
	let bestPenalty = Number.POSITIVE_INFINITY;
	for (let mask = 0; mask < 8; mask++) {
		applyMask(mask);
		drawFormat(mask);
		const penalty = penaltyScore(modules);
		if (penalty < bestPenalty) {
			best = mask;
			bestPenalty = penalty;
		}
		applyMask(mask); // XOR is its own inverse
	}
	applyMask(best);
	drawFormat(best);
	return modules;
}

function penaltyScore(m: boolean[][]): number {
	const size = m.length;
	let score = 0;
	const line = (get: (i: number) => boolean) => {
		let run = 1;
		let history = 0; // last 11 modules as bits, for the 1:1:3:1:1 finder-like pattern
		for (let i = 0; i < size; i++) {
			const cur = get(i);
			if (i > 0 && cur === get(i - 1)) {
				run++;
				if (run === 5) score += 3;
				else if (run > 5) score++;
			} else run = 1;
			history = ((history << 1) | (cur ? 1 : 0)) & 0x7ff;
			if (i >= 10 && (history === 0b10111010000 || history === 0b00001011101)) score += 40;
		}
	};
	for (let y = 0; y < size; y++) line(i => m[y]![i]!);
	for (let x = 0; x < size; x++) line(i => m[i]![x]!);
	for (let y = 0; y < size - 1; y++) {
		for (let x = 0; x < size - 1; x++) {
			const c = m[y]![x];
			if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3;
		}
	}
	let dark = 0;
	for (const row of m) for (const cell of row) if (cell) dark++;
	score += Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
	return score;
}

/** Render for a terminal: two module rows per text line, black on white, 2-module quiet zone. */
export function renderQrTerminal(text: string, level: QrLevel = "M"): string {
	const m = encodeQr(text, level);
	const quiet = 2;
	const dark = (x: number, y: number) => m[y - quiet]?.[x - quiet] === true;
	const n = m.length + quiet * 2;
	const lines: string[] = [];
	for (let y = 0; y < n; y += 2) {
		let row = "\u001b[47m\u001b[30m";
		for (let x = 0; x < n; x++) {
			const top = dark(x, y);
			const bottom = dark(x, y + 1);
			row += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
		}
		lines.push(`${row}\u001b[0m`);
	}
	return lines.join("\n");
}
