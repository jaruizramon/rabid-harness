/**
 * Language-specific structure detection for the code index.
 *
 * Chunk boundaries come from a small per-language declaration matcher applied
 * to a comment/string-masked line. This is deliberately conservative: a missed
 * declaration only broadens a chunk, while a false positive splits one. The
 * brace/indent scanners in `scanner.ts` supply the depth and masking.
 */
export type LanguageFamily = "brace" | "indent" | "end-keyword";

/** One declaration found at the start of a line. */
export interface Declaration {
	/** Normalized structural kind (`function`, `class`, `method`, …). */
	kind: string;
	/** Declared name, without an enclosing container. */
	name: string;
	/** True for a member declaration inside a container (depth > 0). */
	method: boolean;
}

/** Everything the chunker needs to know about a language. */
export interface LanguageSpec {
	/** Canonical id stored in the index. */
	id: string;
	family: LanguageFamily;
	extensions: readonly string[];
	lineComments: readonly string[];
	/** Returns a declaration when `masked` starts one at `depth`. */
	declaration(masked: string, depth: number): Declaration | null;
}

function decl(kind: string, name: string, method: boolean): Declaration {
	return { kind, name, method };
}

const TS_DECL =
	/^\s*(?:@[\w$.]+(?:\([^()]*\))?\s*)*(?:(?:export|default|declare|abstract|async|public|private|protected|static|readonly|override|open|suspend|inline|extern|unsafe|final|partial|mut)\s+)*(?:(function\*?|class|interface|enum|namespace|module|type)\s+([A-Za-z_$][\w$]*)|(const|let|var)\s+([A-Za-z_$][\w$]*)\s*=)/;

const TS_METHOD =
	/^\s*(?:@[\w$.]+(?:\([^()]*\))?\s*)*(?:(?:public|private|protected|static|readonly|override|async|abstract|declare|accessor)\s+)*(?:(?:get|set)\s+([A-Za-z_$][\w$]*)|(constructor|[A-Za-z_$][\w$]*))\s*(?:<[^>]*>)?\s*\([^;{}]*\)\s*(?::[^{]+)?\s*\{/;

const TS_FIELD_ARROW =
	/^\s*(?:(?:public|private|protected|static|readonly|override|declare|accessor)\s+)*([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/;

const NON_METHOD_NAMES: Record<string, true> = {
	if: true,
	for: true,
	while: true,
	switch: true,
	catch: true,
	return: true,
	do: true,
	else: true,
	try: true,
	finally: true,
	typeof: true,
	new: true,
	await: true,
	delete: true,
	void: true,
	yield: true,
	case: true,
	throw: true,
	with: true,
};

const RS_DECL =
	/^\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)*(?:(?:async|const|unsafe|default)\s+)*(?:extern(?:\s+"[^"]*")?\s+)?(fn|struct|enum|trait|impl|mod|union|type)\s+([A-Za-z_]\w*)/;

const RS_METHOD =
	/^\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)*(?:(?:async|const|unsafe|default)\s+)*(?:extern(?:\s+"[^"]*")?\s+)?fn\s+([A-Za-z_]\w*)/;

const GO_DECL = /^\s*(func|type|var|const)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/;

const PY_DECL = /^\s*(?:async\s+)?(def|class)\s+([A-Za-z_]\w*)/;

const JVM_DECL =
	/^\s*(?:@[\w$.]+(?:\([^()]*\))?\s*)*(?:(?:public|private|protected|internal|static|final|abstract|sealed|open|override|suspend|inline|data|value|annotation|const|lateinit)\s+)*(class|interface|enum|record|object|fun|func|struct|protocol|extension|typealias)\s+([A-Za-z_]\w*)/;

const PHP_DECL =
	/^\s*(?:(?:public|private|protected|static|final|abstract|readonly)\s+)*(function|class|interface|trait|enum)\s+([A-Za-z_]\w*)/;

const RB_DECL = /^\s*(def|class|module)\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/;

const LUA_DECL = /^\s*(?:local\s+)?function\s+([A-Za-z_][\w.:]*)/;

const EX_DECL = /^\s*(defmodule|defp?|defmacro|defmacrop)\s+([A-Za-z_]\w*[!?]?)/;

function normalizeFunctionKind(raw: string): string {
	if (raw.startsWith("function") || raw === "def" || raw === "fn" || raw === "func" || raw === "fun") {
		return "function";
	}
	return raw;
}

function tsDeclaration(masked: string, depth: number): Declaration | null {
	if (depth === 0) {
		const match = TS_DECL.exec(masked);
		if (!match) return null;
		const rawKind = match[1] ?? match[3] ?? "const";
		const name = match[2] ?? match[4] ?? "";
		if (!name) return null;
		return decl(normalizeFunctionKind(rawKind), name, false);
	}
	if (depth === 1) {
		const method = TS_METHOD.exec(masked);
		if (method) {
			const name = method[1] ?? method[2] ?? "";
			if (name && !(name in NON_METHOD_NAMES)) return decl("method", name, true);
		}
		const field = TS_FIELD_ARROW.exec(masked);
		if (field) return decl("method", field[1], true);
	}
	return null;
}

function rustDeclaration(masked: string, depth: number): Declaration | null {
	if (depth === 1) {
		const method = RS_METHOD.exec(masked);
		if (method) return decl("method", method[1], true);
	}
	if (depth !== 0) return null;
	const match = RS_DECL.exec(masked);
	if (!match) return null;
	return decl(normalizeFunctionKind(match[1]), match[2], false);
}

function goDeclaration(masked: string, depth: number): Declaration | null {
	if (depth !== 0) return null;
	const match = GO_DECL.exec(masked);
	if (!match) return null;
	return decl(normalizeFunctionKind(match[1]), match[2], false);
}

function pythonDeclaration(masked: string, depth: number): Declaration | null {
	if (depth !== 0) return null;
	const match = PY_DECL.exec(masked);
	if (!match) return null;
	return decl(normalizeFunctionKind(match[1]), match[2], false);
}

function jvmDeclaration(masked: string, depth: number): Declaration | null {
	if (depth !== 0) return null;
	const match = JVM_DECL.exec(masked);
	if (!match) return null;
	return decl(normalizeFunctionKind(match[1]), match[2], false);
}

function phpDeclaration(masked: string, depth: number): Declaration | null {
	if (depth !== 0) return null;
	const match = PHP_DECL.exec(masked);
	if (!match) return null;
	return decl(normalizeFunctionKind(match[1]), match[2], false);
}

function rubyDeclaration(masked: string, _depth: number): Declaration | null {
	const match = RB_DECL.exec(masked);
	if (!match) return null;
	return decl(normalizeFunctionKind(match[1]), match[2], false);
}

function luaDeclaration(masked: string, _depth: number): Declaration | null {
	const match = LUA_DECL.exec(masked);
	if (!match) return null;
	const name = match[1].replace(/^.*[:.]/, "");
	return decl("function", name, false);
}

function elixirDeclaration(masked: string, _depth: number): Declaration | null {
	const match = EX_DECL.exec(masked);
	if (!match) return null;
	const kind = match[1] === "defmodule" ? "module" : "function";
	return decl(kind, match[2], false);
}

const TS_SPEC: LanguageSpec = {
	id: "typescript",
	family: "brace",
	extensions: ["ts", "tsx", "mts", "cts"],
	lineComments: ["//"],
	declaration: tsDeclaration,
};

const JS_SPEC: LanguageSpec = {
	id: "javascript",
	family: "brace",
	extensions: ["js", "jsx", "mjs", "cjs"],
	lineComments: ["//"],
	declaration: tsDeclaration,
};

const RUST_SPEC: LanguageSpec = {
	id: "rust",
	family: "brace",
	extensions: ["rs"],
	lineComments: ["//"],
	declaration: rustDeclaration,
};

const GO_SPEC: LanguageSpec = {
	id: "go",
	family: "brace",
	extensions: ["go"],
	lineComments: ["//"],
	declaration: goDeclaration,
};

const PYTHON_SPEC: LanguageSpec = {
	id: "python",
	family: "indent",
	extensions: ["py", "pyi"],
	lineComments: ["#"],
	declaration: pythonDeclaration,
};

const JVM_SPEC: LanguageSpec = {
	id: "jvm",
	family: "brace",
	extensions: ["java", "kt", "kts", "scala", "swift", "cs", "dart"],
	lineComments: ["//"],
	declaration: jvmDeclaration,
};

const PHP_SPEC: LanguageSpec = {
	id: "php",
	family: "brace",
	extensions: ["php"],
	lineComments: ["//", "#"],
	declaration: phpDeclaration,
};

const RUBY_SPEC: LanguageSpec = {
	id: "ruby",
	family: "end-keyword",
	extensions: ["rb", "rake", "gemspec"],
	lineComments: ["#"],
	declaration: rubyDeclaration,
};

const LUA_SPEC: LanguageSpec = {
	id: "lua",
	family: "end-keyword",
	extensions: ["lua"],
	lineComments: ["--"],
	declaration: luaDeclaration,
};

const ELIXIR_SPEC: LanguageSpec = {
	id: "elixir",
	family: "end-keyword",
	extensions: ["ex", "exs"],
	lineComments: ["#"],
	declaration: elixirDeclaration,
};

/** Brace languages without a declaration matcher: window chunks only. */
const WINDOW_BRACE_EXTENSIONS = ["c", "h", "cc", "cpp", "cxx", "hpp", "hh", "mm", "vue", "svelte"];

function windowSpec(id: string, extensions: readonly string[]): LanguageSpec {
	return {
		id,
		family: "brace",
		extensions,
		lineComments: [],
		declaration: () => null,
	};
}

const SHELL_SPEC = windowSpec("shell", ["sh", "bash", "zsh", "fish"]);
const SQL_SPEC = windowSpec("sql", ["sql"]);
const WINDOW_SPEC = windowSpec("plain", WINDOW_BRACE_EXTENSIONS);
const MARKDOWN_SPEC: LanguageSpec = {
	id: "markdown",
	family: "indent",
	extensions: ["md", "mdx"],
	lineComments: [],
	declaration: masked => {
		const heading = /^(#{1,6})\s+(.+)$/.exec(masked);
		return heading ? decl("heading", heading[2].trim(), false) : null;
	},
};

const SPECS: readonly LanguageSpec[] = [
	TS_SPEC,
	JS_SPEC,
	RUST_SPEC,
	GO_SPEC,
	PYTHON_SPEC,
	JVM_SPEC,
	PHP_SPEC,
	RUBY_SPEC,
	LUA_SPEC,
	ELIXIR_SPEC,
	SHELL_SPEC,
	SQL_SPEC,
	WINDOW_SPEC,
	MARKDOWN_SPEC,
];

const BY_EXTENSION: Record<string, LanguageSpec> = {};
for (const spec of SPECS) {
	for (const extension of spec.extensions) BY_EXTENSION[extension] = spec;
}

/** Lowercase extension without the dot, or "" when the path has none. */
export function extensionOf(filePath: string): string {
	const base = filePath.slice(Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\")) + 1);
	const dot = base.lastIndexOf(".");
	return dot <= 0 ? "" : base.slice(dot + 1).toLowerCase();
}

/** Language spec for a path, or undefined when the file is not indexable code. */
export function languageForPath(filePath: string): LanguageSpec | undefined {
	return BY_EXTENSION[extensionOf(filePath)];
}

/** All indexable extensions (without dots). */
export function indexedExtensions(): string[] {
	return Object.keys(BY_EXTENSION);
}
