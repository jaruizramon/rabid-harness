/**
 * `calculate` — a deterministic parameter sweep the model drives without
 * writing code.
 *
 * The point is arithmetic the model cannot fumble: a formula plus named
 * sliders (`values`, or a `from`/`to`/`step` range) expands to a stable table,
 * with an optional `compare` expression and `delta`/`ratio` columns. There is
 * no I/O, no clock and no randomness, so two runs of the same call are
 * byte-identical — which is what makes it usable for timing-model comparisons
 * and for pinning down a race by replaying fixed inputs.
 */
import { type } from "@rabid/schema";
import type { AgentTool, AgentToolResult } from "@rabid/agent-core";
import { prompt } from "@rabid/utils";

import calculateDescription from "../prompts/tools/calculate.md" with { type: "text" };

const MAX_ROWS = 5_000;
const MAX_SLIDERS = 8;
const MAX_POSITIONS = 1_000;
const MAX_EXPRESSION = 2_000;
const MAX_EQUATIONS = 8;
const MAX_SOLVER_ITERATIONS = 80;
const DEFAULT_PRECISION = 6;
const MAX_PRECISION = 12;

const SliderSchema = type({
	name: type("string").describe("variable name used in the formulas"),
	"values?": type("number").array().atLeastLength(1).atMostLength(MAX_POSITIONS).describe("explicit positions"),
	"from?": type("number").describe("range start"),
	"to?": type("number").describe("range end (inclusive)"),
	"step?": type("number").describe("range step, default 1"),
});

const calculateSchema = type({
	"formula?": type("string").describe(
		"equation (`lhs = rhs`) when solving; a bare expression is only evaluated, never solved",
	),
	"equations?": type("string")
		.array()
		.atLeastLength(1)
		.atMostLength(MAX_EQUATIONS)
		.describe("equations to solve; alternative to formula"),
	"solveFor?": type("string")
		.or(type("string").array().atLeastLength(1).atMostLength(MAX_EQUATIONS))
		.describe("unknown variable or variables to solve for"),
	"values?": type({ "[string]": "number" }).describe("fixed known values, available to formula and equations"),
	"guess?": type({ "[string]": "number" }).describe("initial guesses for nonlinear solving"),
	"sliders?": SliderSchema.array().atMostLength(MAX_SLIDERS),
	"compare?": type("string").describe("second expression; adds compare, delta and ratio columns"),
	"unit?": type("string").describe("result column label"),
	"precision?": type("number").describe(`decimal places, 0-${MAX_PRECISION} (default ${DEFAULT_PRECISION})`),
	"maxRows?": type("number").describe(`row cap (default 2000, hard ${MAX_ROWS})`),
});

type CalculateParams = typeof calculateSchema.infer;
type SliderParams = typeof SliderSchema.infer;

export interface CalculateToolDetails {
	readonly columns: readonly string[];
	readonly rows: readonly (readonly string[])[];
	readonly total: number;
}

// =============================================================================
// Expression evaluator
// =============================================================================

type Token = { kind: "number"; value: number } | { kind: "name"; value: string } | { kind: "op"; value: string };

const CONSTANTS: Record<string, number> = { pi: Math.PI, e: Math.E };

const FUNCTIONS: Record<string, { arity: number | number[]; fn: (args: number[]) => number }> = {
	abs: { arity: 1, fn: args => Math.abs(args[0]!) },
	ceil: { arity: 1, fn: args => Math.ceil(args[0]!) },
	exp: { arity: 1, fn: args => Math.exp(args[0]!) },
	floor: { arity: 1, fn: args => Math.floor(args[0]!) },
	log: { arity: 1, fn: args => Math.log(args[0]!) },
	round: { arity: 1, fn: args => Math.round(args[0]!) },
	sign: { arity: 1, fn: args => Math.sign(args[0]!) },
	sqrt: { arity: 1, fn: args => Math.sqrt(args[0]!) },
	max: { arity: [1, 2, 3, 4], fn: args => Math.max(...args) },
	min: { arity: [1, 2, 3, 4], fn: args => Math.min(...args) },
	pow: { arity: 2, fn: args => args[0]! ** args[1]! },
};

function tokenize(source: string): Token[] {
	const tokens: Token[] = [];
	let index = 0;
	while (index < source.length) {
		const char = source[index]!;
		if (/\s/.test(char)) {
			index++;
			continue;
		}
		if (/[0-9.]/.test(char)) {
			const match = /^[0-9]*\.?[0-9]+(?:[eE][+-]?[0-9]+)?/.exec(source.slice(index));
			if (!match) throw new Error(`invalid number at ${index}`);
			tokens.push({ kind: "number", value: Number(match[0]) });
			index += match[0].length;
			continue;
		}
		if (/[A-Za-z_]/.test(char)) {
			const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index));
			if (!match) throw new Error(`invalid name at ${index}`);
			tokens.push({ kind: "name", value: match[0] });
			index += match[0].length;
			continue;
		}
		if ("+-*/%^(),".includes(char)) {
			tokens.push({ kind: "op", value: char });
			index++;
			continue;
		}
		throw new Error(`unexpected character "${char}" at ${index}`);
	}
	return tokens;
}

class ExpressionParser {
	readonly #tokens: Token[];
	readonly #variables: Record<string, number>;
	#index = 0;

	constructor(source: string, variables: Record<string, number>) {
		this.#tokens = tokenize(source);
		this.#variables = variables;
		if (this.#tokens.length === 0) throw new Error("empty expression");
	}

	parse(): number {
		const value = this.#expression();
		const rest = this.#tokens[this.#index];
		if (rest !== undefined) throw new Error(`unexpected "${String(rest.value)}"`);
		return value;
	}

	#peekOp(op: string): boolean {
		const token = this.#tokens[this.#index];
		return token?.kind === "op" && token.value === op;
	}

	#takeOp(op: string): void {
		if (!this.#peekOp(op)) throw new Error(`expected "${op}"`);
		this.#index++;
	}

	#expression(): number {
		let value = this.#term();
		for (;;) {
			if (this.#peekOp("+")) {
				this.#index++;
				value += this.#term();
			} else if (this.#peekOp("-")) {
				this.#index++;
				value -= this.#term();
			} else {
				return value;
			}
		}
	}

	#term(): number {
		let value = this.#unary();
		for (;;) {
			if (this.#peekOp("*")) {
				this.#index++;
				value *= this.#unary();
			} else if (this.#peekOp("/")) {
				this.#index++;
				value /= this.#unary();
			} else if (this.#peekOp("%")) {
				this.#index++;
				value %= this.#unary();
			} else {
				return value;
			}
		}
	}

	#unary(): number {
		if (this.#peekOp("-")) {
			this.#index++;
			return -this.#unary();
		}
		if (this.#peekOp("+")) {
			this.#index++;
			return this.#unary();
		}
		return this.#power();
	}

	#power(): number {
		const base = this.#primary();
		if (this.#peekOp("^")) {
			this.#index++;
			// Right-associative, and the exponent may be signed: 2^-1, 2^3^2.
			return base ** this.#unary();
		}
		return base;
	}

	#primary(): number {
		const token = this.#tokens[this.#index];
		if (token === undefined) throw new Error("unexpected end of expression");
		this.#index++;
		if (token.kind === "number") return token.value;
		if (token.kind === "name") {
			const name = token.value;
			if (this.#peekOp("(")) {
				this.#index++;
				const args: number[] = [];
				if (!this.#peekOp(")")) {
					for (;;) {
						args.push(this.#expression());
						if (!this.#peekOp(",")) break;
						this.#index++;
					}
				}
				this.#takeOp(")");
				const fn = FUNCTIONS[name];
				if (!fn) throw new Error(`unknown function "${name}"`);
				const allowed = Array.isArray(fn.arity) ? fn.arity : [fn.arity];
				if (!allowed.includes(args.length)) {
					throw new Error(`"${name}" takes ${allowed.join(" or ")} argument(s), got ${args.length}`);
				}
				return fn.fn(args);
			}
			if (Object.hasOwn(this.#variables, name)) return this.#variables[name]!;
			if (Object.hasOwn(CONSTANTS, name)) return CONSTANTS[name]!;
			throw new Error(`unknown name "${name}" (add it as a slider)`);
		}
		if (token.value === "(") {
			const value = this.#expression();
			this.#takeOp(")");
			return value;
		}
		throw new Error(`unexpected "${token.value}"`);
	}
}

function evaluate(source: string, variables: Record<string, number>): number {
	if (source.length > MAX_EXPRESSION) throw new Error(`expression exceeds ${MAX_EXPRESSION} characters`);
	return new ExpressionParser(source, variables).parse();
}

// =============================================================================
// Equations
// =============================================================================

interface Equation {
	readonly source: string;
	readonly lhs: string;
	readonly rhs: string;
	readonly names: ReadonlySet<string>;
}

function assertName(name: string, prefix: string): void {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`${prefix}: "${name}" is not a valid name`);
	if (name === "__proto__" || Object.hasOwn(CONSTANTS, name) || Object.hasOwn(FUNCTIONS, name)) {
		throw new Error(`${prefix}: "${name}" is reserved`);
	}
}

function collectNames(source: string): Set<string> {
	const names = new Set<string>();
	for (const token of tokenize(source)) {
		if (token.kind === "name") names.add(token.value);
	}
	return names;
}

function parseEquation(source: string, label: string): Equation {
	const text = source.trim();
	if (text.length === 0) throw new Error(`${label}: empty equation`);
	if (text.length > MAX_EXPRESSION) throw new Error(`${label}: equation exceeds ${MAX_EXPRESSION} characters`);
	if (text.includes("==") || /[<>]/.test(text)) throw new Error(`${label}: only "=" is supported`);
	const equals = text.indexOf("=");
	if (equals !== -1 && text.indexOf("=", equals + 1) !== -1) {
		throw new Error(`${label}: only one "=" is allowed`);
	}
	const lhs = (equals === -1 ? text : text.slice(0, equals)).trim();
	const rhs = (equals === -1 ? "0" : text.slice(equals + 1)).trim();
	if (lhs.length === 0 || rhs.length === 0) throw new Error(`${label}: both sides of "=" must be non-empty`);
	const names = collectNames(lhs);
	for (const name of collectNames(rhs)) names.add(name);
	return { source: text, lhs, rhs, names };
}

function normalizeSolveFor(value: string | string[] | undefined): string[] {
	if (value === undefined) return [];
	const names = (Array.isArray(value) ? value : [value]).map(name => name.trim());
	if (names.length === 0) throw new Error("solveFor is empty");
	if (names.length > MAX_EQUATIONS) throw new Error(`solveFor has more than ${MAX_EQUATIONS} names`);
	const unique = new Set<string>();
	for (const name of names) {
		assertName(name, "solveFor");
		if (unique.has(name)) throw new Error(`solveFor repeats "${name}"`);
		unique.add(name);
	}
	return names;
}

function maxAbs(values: readonly number[]): number {
	let max = 0;
	for (const value of values) {
		const magnitude = Math.abs(value);
		if (magnitude > max) max = magnitude;
	}
	return max;
}

function dedupeRoots(roots: readonly number[]): number[] {
	const sorted = [...roots].sort((a, b) => a - b);
	const unique: number[] = [];
	for (const root of sorted) {
		const duplicate = unique.some(
			existing => Math.abs(existing - root) <= 1e-7 * Math.max(1, Math.abs(existing), Math.abs(root)),
		);
		if (!duplicate) unique.push(root);
	}
	return unique;
}

function solveLinearSystem(matrix: readonly (readonly number[])[], rhs: readonly number[]): number[] {
	const n = rhs.length;
	const augmented = matrix.map((row, index) => [...row, rhs[index]!]);
	let scale = 1;
	for (const row of augmented) {
		for (const value of row) scale = Math.max(scale, Math.abs(value));
	}
	const threshold = 1e-12 * scale;
	for (let column = 0; column < n; column++) {
		let pivot = column;
		for (let row = column + 1; row < n; row++) {
			if (Math.abs(augmented[row]![column]!) > Math.abs(augmented[pivot]![column]!)) pivot = row;
		}
		if (Math.abs(augmented[pivot]![column]!) <= threshold) {
			throw new Error("equations are singular; no unique solution");
		}
		if (pivot !== column) {
			const swap = augmented[pivot]!;
			augmented[pivot] = augmented[column]!;
			augmented[column] = swap;
		}
		const divisor = augmented[column]![column]!;
		for (let row = column + 1; row < n; row++) {
			const factor = augmented[row]![column]! / divisor;
			if (factor === 0) continue;
			for (let index = column; index <= n; index++) {
				augmented[row]![index] = augmented[row]![index]! - factor * augmented[column]![index]!;
			}
		}
	}
	const solution = Array.from({ length: n }, () => 0);
	for (let row = n - 1; row >= 0; row--) {
		let sum = augmented[row]![n]!;
		for (let column = row + 1; column < n; column++) {
			sum -= augmented[row]![column]! * solution[column]!;
		}
		solution[row] = sum / augmented[row]![row]!;
	}
	return solution;
}

function solveOne(
	equation: Equation,
	variables: Record<string, number>,
	unknown: string,
	guess: number | undefined,
): number[] {
	const scope = { ...variables };
	const at = (value: number): number => {
		scope[unknown] = value;
		return evaluate(equation.lhs, scope) - evaluate(equation.rhs, scope);
	};
	const roots: number[] = [];
	const f0 = at(0);
	const f1 = at(1);
	const f2 = at(2);
	if ([f0, f1, f2].every(Number.isFinite)) {
		const scale = Math.max(1, Math.abs(f0), Math.abs(f1), Math.abs(f2));
		if (Math.abs(f2 - 2 * f1 + f0) <= 1e-9 * scale) {
			const slope = f1 - f0;
			if (Math.abs(slope) <= 1e-12 * scale) {
				if (Math.abs(f0) <= 1e-9 * scale) {
					throw new Error(`the equation holds for every value of "${unknown}"`);
				}
				throw new Error(`no value of "${unknown}" satisfies the equation`);
			}
			const root = -f0 / slope;
			const residual = at(root);
			if (Number.isFinite(residual) && Math.abs(residual) <= 1e-6 * scale) roots.push(root);
		}
	}

	const starts: number[] = [];
	if (guess !== undefined && Number.isFinite(guess)) starts.push(guess);
	starts.push(1, -1, 0, 10, -10, 0.1, -0.1, 100, -100, 1_000, -1_000);
	const finiteProbes = [f0, f1, f2].filter(Number.isFinite);
	const functionScale = Math.max(1, ...finiteProbes.map(value => Math.abs(value)));
	const tolerance = 1e-9 * functionScale;
	for (const start of starts) {
		let x = start;
		let residual = at(x);
		if (!Number.isFinite(residual)) continue;
		let converged = false;
		for (let iteration = 0; iteration < MAX_SOLVER_ITERATIONS; iteration++) {
			if (Math.abs(residual) <= tolerance) {
				converged = true;
				break;
			}
			const step = 1e-6 * Math.max(1, Math.abs(x));
			const plus = at(x + step);
			const minus = at(x - step);
			if (!Number.isFinite(plus) || !Number.isFinite(minus)) break;
			const derivative = (plus - minus) / (2 * step);
			if (!Number.isFinite(derivative) || Math.abs(derivative) <= 1e-14) break;
			const delta = -residual / derivative;
			if (!Number.isFinite(delta)) break;
			if (Math.abs(delta) <= 1e-12 * Math.max(1, Math.abs(x))) {
				converged = true;
				break;
			}
			let accepted = false;
			for (let halving = 0; halving < 24; halving++) {
				const candidate = x + delta / 2 ** halving;
				const candidateResidual = at(candidate);
				if (Number.isFinite(candidateResidual) && Math.abs(candidateResidual) < Math.abs(residual)) {
					x = candidate;
					residual = candidateResidual;
					accepted = true;
					break;
				}
			}
			if (!accepted) break;
		}
		if (converged || Math.abs(residual) <= tolerance) roots.push(x);
	}

	const unique = dedupeRoots(roots);
	if (unique.length === 0) {
		throw new Error(`no real solution found for "${unknown}" (give a guess or check the equation)`);
	}
	if (guess !== undefined && unique.length > 1) {
		return [unique.reduce((best, root) => (Math.abs(root - guess) < Math.abs(best - guess) ? root : best))];
	}
	return unique;
}

function systemResiduals(
	equations: readonly Equation[],
	variables: Record<string, number>,
	unknowns: readonly string[],
	values: readonly number[],
): number[] {
	const scope = { ...variables };
	for (let index = 0; index < unknowns.length; index++) scope[unknowns[index]!] = values[index]!;
	return equations.map(equation => evaluate(equation.lhs, scope) - evaluate(equation.rhs, scope));
}

function solveLinearSystemFromProbes(
	equations: readonly Equation[],
	variables: Record<string, number>,
	unknowns: readonly string[],
	base: readonly number[],
): number[] | undefined {
	if (!base.every(Number.isFinite)) return undefined;
	const n = unknowns.length;
	const zeros = unknowns.map(() => 0);
	const columns: number[][] = [];
	for (let index = 0; index < n; index++) {
		const unit = zeros.slice();
		unit[index] = 1;
		const values = systemResiduals(equations, variables, unknowns, unit);
		if (!values.every(Number.isFinite)) return undefined;
		columns.push(values.map((value, row) => value - base[row]!));
	}

	const scale = Math.max(1, maxAbs(base), ...columns.map(column => maxAbs(column)));
	for (let index = 0; index < n; index++) {
		const doubled = zeros.slice();
		doubled[index] = 2;
		const values = systemResiduals(equations, variables, unknowns, doubled);
		const matches = values.every(
			(value, row) =>
				Number.isFinite(value) && Math.abs(value - (base[row]! + 2 * columns[index]![row]!)) <= 1e-8 * scale,
		);
		if (!matches) return undefined;
	}
	for (let left = 0; left < n; left++) {
		for (let right = left + 1; right < n; right++) {
			const combined = zeros.slice();
			combined[left] = 1;
			combined[right] = 1;
			const values = systemResiduals(equations, variables, unknowns, combined);
			const matches = values.every(
				(value, row) =>
					Number.isFinite(value) &&
					Math.abs(value - (base[row]! + columns[left]![row]! + columns[right]![row]!)) <= 1e-8 * scale,
			);
			if (!matches) return undefined;
		}
	}

	const matrix = Array.from({ length: n }, (_, row) =>
		Array.from({ length: n }, (_, column) => columns[column]![row]!),
	);
	const solution = solveLinearSystem(
		matrix,
		base.map(value => -value),
	);
	const check = systemResiduals(equations, variables, unknowns, solution);
	const valid = check.every((value, row) => Math.abs(value) <= 1e-6 * Math.max(1, Math.abs(base[row]!)));
	return valid ? solution : undefined;
}

function solveSystemNewton(
	equations: readonly Equation[],
	variables: Record<string, number>,
	unknowns: readonly string[],
	guesses: Record<string, number>,
	functionScale: number,
): number[] {
	const n = unknowns.length;
	const starts: number[][] = [unknowns.map(name => guesses[name] ?? 1)];
	for (const scalar of [0, 1, -1, 10, -10, 0.1, -0.1]) {
		starts.push(unknowns.map(() => scalar));
	}
	for (const start of starts) {
		let values = start.slice();
		let residuals = systemResiduals(equations, variables, unknowns, values);
		if (!residuals.every(Number.isFinite)) continue;
		const tolerance = 1e-9 * functionScale;
		let converged = false;
		for (let iteration = 0; iteration < MAX_SOLVER_ITERATIONS; iteration++) {
			if (maxAbs(residuals) <= tolerance) {
				converged = true;
				break;
			}
			const jacobian = Array.from({ length: n }, () => Array.from({ length: n }, () => 0));
			let validJacobian = true;
			for (let column = 0; column < n; column++) {
				const step = 1e-6 * Math.max(1, Math.abs(values[column]!));
				const plus = values.slice();
				const minus = values.slice();
				plus[column] = plus[column]! + step;
				minus[column] = minus[column]! - step;
				const plusResiduals = systemResiduals(equations, variables, unknowns, plus);
				const minusResiduals = systemResiduals(equations, variables, unknowns, minus);
				if (!plusResiduals.every(Number.isFinite) || !minusResiduals.every(Number.isFinite)) {
					validJacobian = false;
					break;
				}
				for (let row = 0; row < n; row++) {
					jacobian[row]![column] = (plusResiduals[row]! - minusResiduals[row]!) / (2 * step);
				}
			}
			if (!validJacobian) break;
			let delta: number[];
			try {
				delta = solveLinearSystem(
					jacobian,
					residuals.map(value => -value),
				);
			} catch {
				break;
			}
			if (maxAbs(delta) <= 1e-12 * Math.max(1, maxAbs(values))) {
				converged = true;
				break;
			}
			let accepted = false;
			for (let halving = 0; halving < 20; halving++) {
				const candidate = values.map((value, index) => value + delta[index]! / 2 ** halving);
				const candidateResiduals = systemResiduals(equations, variables, unknowns, candidate);
				if (candidateResiduals.every(Number.isFinite) && maxAbs(candidateResiduals) < maxAbs(residuals)) {
					values = candidate;
					residuals = candidateResiduals;
					accepted = true;
					break;
				}
			}
			if (!accepted) break;
		}
		if (converged || maxAbs(residuals) <= tolerance) return values;
	}

	throw new Error(`no solution found for ${unknowns.join(", ")} (give a guess or check the equations)`);
}

function solveSystem(
	equations: readonly Equation[],
	variables: Record<string, number>,
	unknowns: readonly string[],
	guesses: Record<string, number>,
): number[] {
	const base = systemResiduals(
		equations,
		variables,
		unknowns,
		unknowns.map(() => 0),
	);
	const linear = solveLinearSystemFromProbes(equations, variables, unknowns, base);
	if (linear !== undefined) return linear;
	const functionScale = Math.max(1, ...base.filter(Number.isFinite).map(value => Math.abs(value)));
	return solveSystemNewton(equations, variables, unknowns, guesses, functionScale);
}

// =============================================================================
// Sweep
// =============================================================================

interface Axis {
	readonly name: string;
	readonly values: readonly number[];
}

function resolveAxis(slider: SliderParams, index: number): Axis {
	const name = slider.name.trim();
	assertName(name, `slider ${index + 1}`);
	if (slider.values !== undefined) {
		if (slider.values.length === 0) throw new Error(`slider "${name}": values is empty`);
		if (slider.values.length > MAX_POSITIONS) throw new Error(`slider "${name}": more than ${MAX_POSITIONS} values`);
		return { name, values: slider.values };
	}
	if (slider.from === undefined || slider.to === undefined) {
		throw new Error(`slider "${name}": needs values or from/to/step`);
	}
	const step = slider.step ?? 1;
	if (!(step > 0)) throw new Error(`slider "${name}": step must be positive`);
	if (slider.to < slider.from) throw new Error(`slider "${name}": to < from`);
	const count = Math.floor((slider.to - slider.from) / step + 1e-9) + 1;
	if (count > MAX_POSITIONS) throw new Error(`slider "${name}": more than ${MAX_POSITIONS} positions`);
	const values = Array.from({ length: count }, (_, position) => slider.from! + position * step);
	return { name, values };
}

function formatNumber(value: number, precision: number): string {
	if (!Number.isFinite(value)) return String(value);
	if (Number.isInteger(value) || Math.abs(value) >= 1e15) return String(value);
	const fixed = value.toFixed(precision).replace(/0+$/, "").replace(/\.$/, "");
	return fixed === "-0" ? "0" : fixed;
}

// =============================================================================
// Tool
// =============================================================================

export class CalculateTool implements AgentTool<typeof calculateSchema, CalculateToolDetails> {
	readonly name = "calculate";
	readonly approval = "read" as const;
	readonly label = "Calculate";
	readonly summary = "Deterministic parameter sweep and equation solver";
	readonly description: string;
	readonly parameters = calculateSchema;
	readonly strict = true;
	readonly concurrency = "shared";
	// Top-level, not an xd:// device: the model must reach for it mid-thought,
	// and xdev is on by default.
	readonly loadMode = "essential";

	constructor() {
		this.description = prompt.render(calculateDescription);
	}

	async execute(
		_toolCallId: string,
		params: CalculateParams,
		_signal?: AbortSignal,
	): Promise<AgentToolResult<CalculateToolDetails>> {
		try {
			const precision = Math.min(MAX_PRECISION, Math.max(0, Math.trunc(params.precision ?? DEFAULT_PRECISION)));
			const maxRows = Math.min(MAX_ROWS, Math.max(1, Math.trunc(params.maxRows ?? 2_000)));
			const axes = (params.sliders ?? []).map(resolveAxis);
			const total = axes.reduce((count, axis) => count * axis.values.length, 1);
			if (total > maxRows) {
				throw new Error(`${total} rows exceeds the cap of ${maxRows}; narrow a slider or raise maxRows`);
			}

			const sources = params.equations ?? (params.formula === undefined ? [] : [params.formula]);
			if (params.equations !== undefined && params.formula !== undefined) {
				throw new Error("use formula or equations, not both");
			}
			if (sources.length === 0) throw new Error("formula or equations is required");
			const unknowns = normalizeSolveFor(params.solveFor);
			const solving = unknowns.length > 0;
			if (!solving) {
				if (params.equations !== undefined) throw new Error("equations require solveFor");
				if (sources.length > 1) throw new Error("equations require solveFor");
				if (sources[0]!.includes("="))
					throw new Error("this is an equation, not an expression: add solveFor, or drop the `=` to evaluate");
				if (params.guess !== undefined) throw new Error("guess is only available with solveFor");
			}
			if (solving && params.compare !== undefined) throw new Error("compare is only available without solveFor");
			if (solving && params.unit !== undefined) throw new Error("unit is only available without solveFor");
			const equations = sources.map((source, index) => parseEquation(source, `equation ${index + 1}`));
			if (solving && equations.length !== unknowns.length) {
				throw new Error(
					`${equations.length} equation${equations.length === 1 ? "" : "s"} for ${unknowns.length} unknown${unknowns.length === 1 ? "" : "s"}; systems need one equation per unknown`,
				);
			}

			const fixed: Record<string, number> = {};
			for (const [name, value] of Object.entries(params.values ?? {})) {
				assertName(name, "values");
				if (!Number.isFinite(value)) throw new Error(`values.${name}: must be finite`);
				fixed[name] = value;
			}
			const axisNames = new Set(axes.map(axis => axis.name));
			for (const axis of axes) {
				if (Object.hasOwn(fixed, axis.name)) throw new Error(`"${axis.name}" is both a slider and a value`);
			}
			const unknownNames = new Set(unknowns);
			for (const unknown of unknowns) {
				if (axisNames.has(unknown)) throw new Error(`"${unknown}" is both a slider and solved for`);
				if (Object.hasOwn(fixed, unknown)) throw new Error(`"${unknown}" is both a value and solved for`);
				if (!equations.some(equation => equation.names.has(unknown))) {
					throw new Error(`solveFor "${unknown}" does not appear in the equations`);
				}
			}
			for (const [name, value] of Object.entries(params.guess ?? {})) {
				assertName(name, "guess");
				if (!unknownNames.has(name)) throw new Error(`guess "${name}" is not solved for`);
				if (!Number.isFinite(value)) throw new Error(`guess.${name}: must be finite`);
			}
			for (const equation of equations) {
				for (const name of equation.names) {
					if (Object.hasOwn(CONSTANTS, name) || Object.hasOwn(FUNCTIONS, name)) continue;
					if (unknownNames.has(name) || axisNames.has(name) || Object.hasOwn(fixed, name)) continue;
					throw new Error(`unknown name "${name}" (add it to values, sliders, or solveFor)`);
				}
			}

			const columns = solving
				? [...axes.map(axis => axis.name), ...unknowns]
				: [
						...axes.map(axis => axis.name),
						params.unit ?? "result",
						...(params.compare === undefined ? [] : ["compare", "delta", "ratio"]),
					];

			const rows: string[][] = [];
			const indices = axes.map(() => 0);
			for (let row = 0; row < total; row++) {
				const variables: Record<string, number> = { ...fixed };
				for (let axisIndex = 0; axisIndex < axes.length; axisIndex++) {
					const axis = axes[axisIndex]!;
					variables[axis.name] = axis.values[indices[axisIndex]!]!;
				}
				const cells = axes.map(axis => formatNumber(variables[axis.name]!, precision));
				if (solving) {
					if (equations.length === 1) {
						const roots = solveOne(equations[0]!, variables, unknowns[0]!, params.guess?.[unknowns[0]!]);
						cells.push(roots.map(root => formatNumber(root, precision)).join(", "));
					} else {
						const solution = solveSystem(equations, variables, unknowns, params.guess ?? {});
						for (const value of solution) cells.push(formatNumber(value, precision));
					}
				} else {
					const result = evaluate(sources[0]!, variables);
					cells.push(formatNumber(result, precision));
					if (params.compare !== undefined) {
						const comparison = evaluate(params.compare, variables);
						cells.push(
							formatNumber(comparison, precision),
							formatNumber(result - comparison, precision),
							comparison === 0 ? "—" : formatNumber(result / comparison, precision),
						);
					}
				}
				rows.push(cells);
				for (let axisIndex = axes.length - 1; axisIndex >= 0; axisIndex--) {
					indices[axisIndex]++;
					if (indices[axisIndex]! < axes[axisIndex]!.values.length) break;
					indices[axisIndex] = 0;
				}
			}

			const heading = solving
				? `# deterministic solve · ${total} row${total === 1 ? "" : "s"} · solved for ${unknowns.join(", ")} · precision ${precision}`
				: `# deterministic sweep · ${total} row${total === 1 ? "" : "s"} · precision ${precision}`;
			const lines = [
				heading,
				"",
				`| ${columns.join(" | ")} |`,
				`| ${columns.map(() => "---").join(" | ")} |`,
				...rows.map(cells => `| ${cells.join(" | ")} |`),
			];
			return {
				content: [{ type: "text", text: lines.join("\n") }],
				details: { columns, rows, total },
			};
		} catch (error) {
			return {
				content: [{ type: "text", text: `calculate: ${error instanceof Error ? error.message : String(error)}` }],
				details: { columns: [], rows: [], total: 0 },
				isError: true,
			};
		}
	}
}
