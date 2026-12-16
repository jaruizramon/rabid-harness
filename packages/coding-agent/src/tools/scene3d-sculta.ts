/**
 * Sculta bridge for scene3d's `sculta` op. Sculta (github.com/wrong-nebula/sculta,
 * GPL-3.0-or-later) is a headless B-rep/CSG modeller; it runs here as a separate
 * program — the pinned release binary from `tools-manager` — and is never linked.
 * The script is evaluated with `--scene`, the GLB it writes is read back, and every
 * mesh-bearing node becomes one triangle mesh in scene3d's frame. glTF is Y-up like
 * three.js, and Sculta already converts its Z-up model space on export.
 */
import * as path from "node:path";
import { ptree, TempDir } from "@rabid/utils";
import { ensureTool } from "../utils/tools-manager";

/** A Boolean on a dense pattern takes milliseconds; a minute means a runaway script. */
const SCULTA_TIMEOUT_MS = 60_000;

export interface ScultaMesh {
	/** glTF node name: the script's part name, or `<inst name>_<k>` for an instance. */
	readonly name: string;
	/** World positions, xyz per vertex, Y up, script units (metres by default). */
	readonly positions: Float32Array;
	readonly normals: Float32Array;
	/** Counter-clockwise triangles. */
	readonly indices: Uint32Array;
	/** sRGB `#rrggbb` of the first primitive's base colour, when the script set a material. */
	readonly color?: string;
}

export interface ScultaRun {
	readonly meshes: readonly ScultaMesh[];
	/** Sculta's compact observation and lint lines. */
	readonly report: string;
}

/** Evaluate a Sculta-Pipe script and return its exported parts. */
export async function runSculta(code: string, signal?: AbortSignal): Promise<ScultaRun> {
	const bin = await ensureTool("sculta", { signal, silent: true });
	if (!bin) {
		throw new Error(
			"sculta is unavailable: the pinned release only ships Linux builds and its download failed or is unsupported here. " +
				"Put a `sculta` binary on PATH (cargo build --release in github.com/wrong-nebula/sculta).",
		);
	}
	await using tmp = await TempDir.create("@rabid-sculta-");
	const out = path.join(tmp.path(), "scene.glb");
	const result = await ptree.exec([bin, "eval", "--critique", "--scene", "--out", out, "-"], {
		input: code,
		signal,
		timeout: SCULTA_TIMEOUT_MS,
		allowNonZero: true,
		stderr: "full",
	});
	if (result.exitCode !== 0) {
		const message = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n");
		throw new Error(`sculta rejected the script (exit ${result.exitCode}):\n${message || "no output"}`);
	}
	return { meshes: parseScultaGlb(await Bun.file(out).bytes()), report: result.stdout.trim() };
}

interface GltfNode {
	name?: string;
	mesh?: number;
	children?: number[];
	matrix?: number[];
	translation?: number[];
	rotation?: number[];
	scale?: number[];
}

interface GltfAccessor {
	bufferView?: number;
	byteOffset?: number;
	componentType: number;
	count: number;
	type: string;
	sparse?: unknown;
}

interface GltfDocument {
	scene?: number;
	scenes?: { nodes?: number[] }[];
	nodes?: GltfNode[];
	meshes?: {
		name?: string;
		primitives: { attributes: Record<string, number>; indices?: number; material?: number; mode?: number }[];
	}[];
	materials?: { pbrMetallicRoughness?: { baseColorFactor?: number[] } }[];
	accessors?: GltfAccessor[];
	bufferViews?: { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number }[];
	buffers?: { uri?: string; byteLength: number }[];
}

const GLB_MAGIC = 0x46546c67; // "glTF"
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const COMPONENT_BYTES: Record<number, number> = { 5121: 1, 5123: 2, 5125: 4, 5126: 4 };
const TYPE_WIDTH: Record<string, number> = { SCALAR: 1, VEC3: 3 };

/** Column-major 4x4, as glTF stores `matrix`. */
type Mat4 = readonly number[];

const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function multiply(a: Mat4, b: Mat4): Mat4 {
	const out: number[] = Array.from({ length: 16 }, () => 0);
	for (let col = 0; col < 4; col++) {
		for (let row = 0; row < 4; row++) {
			let sum = 0;
			for (let k = 0; k < 4; k++) sum += a[k * 4 + row]! * b[col * 4 + k]!;
			out[col * 4 + row] = sum;
		}
	}
	return out;
}

/** A node's local transform: its `matrix`, or T * R * S. */
function localMatrix(node: GltfNode): Mat4 {
	if (node.matrix?.length === 16) return node.matrix;
	const [tx, ty, tz] = node.translation ?? [0, 0, 0];
	const [x, y, z, w] = node.rotation ?? [0, 0, 0, 1];
	const [sx, sy, sz] = node.scale ?? [1, 1, 1];
	return [
		(1 - 2 * (y! * y! + z! * z!)) * sx!,
		2 * (x! * y! + z! * w!) * sx!,
		2 * (x! * z! - y! * w!) * sx!,
		0,
		2 * (x! * y! - z! * w!) * sy!,
		(1 - 2 * (x! * x! + z! * z!)) * sy!,
		2 * (y! * z! + x! * w!) * sy!,
		0,
		2 * (x! * z! + y! * w!) * sz!,
		2 * (y! * z! - x! * w!) * sz!,
		(1 - 2 * (x! * x! + y! * y!)) * sz!,
		0,
		tx!,
		ty!,
		tz!,
		1,
	];
}

/** Linear glTF channel to the sRGB hex scene3d colours use. */
function srgbHex(linear: readonly number[]): string {
	return `#${linear
		.slice(0, 3)
		.map(value => {
			const c = Math.min(1, Math.max(0, value));
			const srgb = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
			return Math.round(srgb * 255)
				.toString(16)
				.padStart(2, "0");
		})
		.join("")}`;
}

/**
 * Read a binary glTF into one world-space mesh per mesh-bearing node. Only what
 * Sculta writes is accepted — one embedded buffer, float VEC3 attributes, unsigned
 * indices, triangle lists — and anything else is an error rather than a guess.
 */
export function parseScultaGlb(bytes: Uint8Array): ScultaMesh[] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (bytes.byteLength < 20 || view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) {
		throw new Error("sculta output is not a glTF 2.0 binary");
	}
	let doc: GltfDocument | undefined;
	let bin: Uint8Array | undefined;
	for (let offset = 12; offset + 8 <= bytes.byteLength;) {
		const length = view.getUint32(offset, true);
		const type = view.getUint32(offset + 4, true);
		const body = bytes.subarray(offset + 8, offset + 8 + length);
		if (type === CHUNK_JSON) doc = JSON.parse(new TextDecoder().decode(body)) as GltfDocument;
		else if (type === CHUNK_BIN) bin = body;
		offset += 8 + length;
	}
	if (!doc) throw new Error("sculta GLB has no JSON chunk");
	if (doc.buffers?.some(buffer => buffer.uri !== undefined))
		throw new Error("sculta GLB references an external buffer");

	const accessor = (
		index: number,
		label: string,
	): { data: DataView; width: number; component: number; count: number; stride: number } => {
		const acc = doc.accessors?.[index];
		if (!acc || acc.bufferView === undefined || acc.sparse !== undefined) {
			throw new Error(`sculta GLB ${label}: unsupported accessor ${index}`);
		}
		const bufferView = doc.bufferViews?.[acc.bufferView];
		const component = COMPONENT_BYTES[acc.componentType];
		const width = TYPE_WIDTH[acc.type];
		if (!bufferView || !bin || component === undefined || width === undefined) {
			throw new Error(`sculta GLB ${label}: unsupported accessor ${index} (${acc.type}/${acc.componentType})`);
		}
		const start = (bufferView.byteOffset ?? 0) + (acc.byteOffset ?? 0);
		const stride = bufferView.byteStride ?? component * width;
		const span = acc.count === 0 ? 0 : stride * (acc.count - 1) + component * width;
		if (start + span > bin.byteLength) throw new Error(`sculta GLB ${label}: accessor ${index} overruns the buffer`);
		return {
			data: new DataView(bin.buffer, bin.byteOffset + start, span),
			width,
			component: acc.componentType,
			count: acc.count,
			stride,
		};
	};
	const readVec3 = (index: number, label: string): Float32Array => {
		const acc = accessor(index, label);
		if (acc.width !== 3 || acc.component !== 5126) throw new Error(`sculta GLB ${label}: expected float VEC3`);
		const out = new Float32Array(acc.count * 3);
		for (let i = 0; i < acc.count; i++) {
			for (let k = 0; k < 3; k++) out[i * 3 + k] = acc.data.getFloat32(i * acc.stride + k * 4, true);
		}
		return out;
	};
	const readIndices = (index: number): Uint32Array => {
		const acc = accessor(index, "indices");
		if (acc.width !== 1 || acc.component === 5126) throw new Error("sculta GLB indices: expected unsigned integers");
		const out = new Uint32Array(acc.count);
		for (let i = 0; i < acc.count; i++) {
			const at = i * acc.stride;
			out[i] =
				acc.component === 5121
					? acc.data.getUint8(at)
					: acc.component === 5123
						? acc.data.getUint16(at, true)
						: acc.data.getUint32(at, true);
		}
		return out;
	};

	const meshes: ScultaMesh[] = [];
	const visit = (nodeIndex: number, parent: Mat4, depth: number): void => {
		const node = doc.nodes?.[nodeIndex];
		if (!node || depth > 64) throw new Error(`sculta GLB: bad node ${nodeIndex}`);
		const world = multiply(parent, localMatrix(node));
		if (node.mesh !== undefined) meshes.push(bakeMesh(node, world));
		for (const child of node.children ?? []) visit(child, world, depth + 1);
	};
	const bakeMesh = (node: GltfNode, m: Mat4): ScultaMesh => {
		const mesh = doc.meshes?.[node.mesh!];
		if (!mesh) throw new Error(`sculta GLB: node "${node.name ?? ""}" names a missing mesh`);
		// normals take the inverse transpose; a mirroring transform also flips the winding
		const c0 = [m[0]!, m[1]!, m[2]!];
		const c1 = [m[4]!, m[5]!, m[6]!];
		const c2 = [m[8]!, m[9]!, m[10]!];
		const cross = (a: number[], b: number[]) => [
			a[1]! * b[2]! - a[2]! * b[1]!,
			a[2]! * b[0]! - a[0]! * b[2]!,
			a[0]! * b[1]! - a[1]! * b[0]!,
		];
		const n0 = cross(c1, c2);
		const n1 = cross(c2, c0);
		const n2 = cross(c0, c1);
		const det = c0[0]! * n0[0]! + c0[1]! * n0[1]! + c0[2]! * n0[2]!;
		if (Math.abs(det) < 1e-12) throw new Error(`sculta GLB: node "${node.name ?? ""}" has a singular transform`);
		const positions: number[] = [];
		const normals: number[] = [];
		const indices: number[] = [];
		let color: string | undefined;
		for (const primitive of mesh.primitives) {
			if ((primitive.mode ?? 4) !== 4) throw new Error("sculta GLB: only triangle lists are supported");
			const pos = primitive.attributes.POSITION;
			const nor = primitive.attributes.NORMAL;
			if (pos === undefined || nor === undefined || primitive.indices === undefined) {
				throw new Error("sculta GLB: a primitive lacks POSITION, NORMAL or indices");
			}
			const p = readVec3(pos, "POSITION");
			const n = readVec3(nor, "NORMAL");
			const tri = readIndices(primitive.indices);
			const base = positions.length / 3;
			for (let i = 0; i < p.length; i += 3) {
				const [x, y, z] = [p[i]!, p[i + 1]!, p[i + 2]!];
				positions.push(
					m[0]! * x + m[4]! * y + m[8]! * z + m[12]!,
					m[1]! * x + m[5]! * y + m[9]! * z + m[13]!,
					m[2]! * x + m[6]! * y + m[10]! * z + m[14]!,
				);
				const [a, b, c] = [n[i]!, n[i + 1]!, n[i + 2]!];
				const nx = (n0[0]! * a + n1[0]! * b + n2[0]! * c) / det;
				const ny = (n0[1]! * a + n1[1]! * b + n2[1]! * c) / det;
				const nz = (n0[2]! * a + n1[2]! * b + n2[2]! * c) / det;
				const len = Math.hypot(nx, ny, nz) || 1;
				normals.push(nx / len, ny / len, nz / len);
			}
			for (let i = 0; i + 2 < tri.length; i += 3) {
				if (det < 0) indices.push(base + tri[i]!, base + tri[i + 2]!, base + tri[i + 1]!);
				else indices.push(base + tri[i]!, base + tri[i + 1]!, base + tri[i + 2]!);
			}
			const factor =
				primitive.material === undefined
					? undefined
					: doc.materials?.[primitive.material]?.pbrMetallicRoughness?.baseColorFactor;
			color ??= factor ? srgbHex(factor) : undefined;
		}
		return {
			name: node.name ?? mesh.name ?? `mesh${node.mesh}`,
			positions: new Float32Array(positions),
			normals: new Float32Array(normals),
			indices: new Uint32Array(indices),
			...(color ? { color } : {}),
		};
	};
	const roots = doc.scenes?.[doc.scene ?? 0]?.nodes ?? [];
	for (const root of roots) visit(root, IDENTITY, 0);
	return meshes;
}
