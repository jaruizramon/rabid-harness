// rabid web client. One module, no build step. Talks to /api/* and to /ws/:worker, which is a
// transparent bridge to a `rabid --mode rpc-ui` process (protocol: docs/rpc.md).
/* global marked, hljs */

// ───────────────────────────── helpers ─────────────────────────────
const app = document.getElementById("app");

function h(tag, props, ...kids) {
	const el = document.createElement(tag);
	for (const [key, value] of Object.entries(props || {})) {
		if (value === undefined || value === null || value === false) continue;
		if (key === "class") el.className = value;
		else if (key === "text") el.textContent = value;
		else if (key === "html") el.innerHTML = value;
		else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
		else if (key === "style" && typeof value === "object") Object.assign(el.style, value);
		else if (key in el && key !== "list" && key !== "form") el[key] = value;
		else el.setAttribute(key, value === true ? "" : value);
	}
	append(el, kids);
	return el;
}

function append(el, kids) {
	for (const kid of kids.flat(Infinity)) {
		if (kid === null || kid === undefined || kid === false) continue;
		el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
	}
	return el;
}

/** `replaceChildren` that skips null/false (the DOM would render them as the text "null"). */
function fill(el, ...kids) {
	el.replaceChildren(...kids.flat(Infinity).filter(k => k !== null && k !== undefined && k !== false));
}

const escapeHtml = s =>
	String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function basename(p) {
	const parts = String(p || "")
		.split("/")
		.filter(Boolean);
	return parts[parts.length - 1] || "/";
}

function shortPath(p, home) {
	if (!p) return "";
	return home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

function ago(ms) {
	if (!ms) return "";
	const s = Math.max(0, (Date.now() - ms) / 1000);
	if (s < 60) return "now";
	if (s < 3600) return `${Math.floor(s / 60)}m ago`;
	if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
	if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
	return new Date(ms).toLocaleDateString();
}

function fmtTokens(n) {
	if (n === undefined || n === null) return "?";
	if (n < 1000) return String(n);
	if (n < 1e6) return `${(n / 1000).toFixed(n < 10000 ? 1 : 0)}k`;
	return `${(n / 1e6).toFixed(1)}M`;
}

function fmtBytes(n) {
	if (n < 1024) return `${n} B`;
	if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
	return `${(n / 1048576).toFixed(1)} MB`;
}

/** Clipboard API needs a secure context; plain-HTTP LAN access falls back to execCommand. */
async function copyText(text) {
	try {
		if (navigator.clipboard && isSecureContext) await navigator.clipboard.writeText(text);
		else {
			const ta = h("textarea", { value: text, style: { position: "fixed", opacity: "0" } });
			document.body.append(ta);
			ta.select();
			const ok = document.execCommand("copy");
			ta.remove();
			if (!ok) throw new Error("copy refused");
		}
		toast("Copied", "", 1200);
	} catch {
		toast("Copy blocked by the browser", "err");
	}
}

const isTouch = matchMedia("(pointer: coarse)").matches;
const rawUrl = (path, download) => `/api/fs/raw?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;

// ───────────────────────────── markdown (untrusted input: HTML is always escaped) ─────────────────────────────
const SAFE_LINK = /^(https?:|mailto:|#)/i;

function localTarget(href) {
	if (href.startsWith("file://")) return decodeURIComponent(href.slice(7));
	return href.startsWith("/") && !href.startsWith("//") ? href : null;
}

marked.use({
	breaks: true,
	gfm: true,
	renderer: {
		code(token) {
			const { text, lang } = token;
			let out;
			try {
				out = lang && hljs.getLanguage(lang) ? hljs.highlight(text, { language: lang }).value : escapeHtml(text);
			} catch {
				out = escapeHtml(text);
			}
			return `<pre><code class="hljs">${out}</code></pre>`;
		},
		html: token => escapeHtml(token.text),
		codespan: token => `<code>${escapeHtml(token.text)}</code>`,
		text(token) {
			if (token.tokens) return this.parser.parseInline(token.tokens);
			return token.escaped ? token.text : escapeHtml(token.text);
		},
		link(token) {
			const inner = this.parser.parseInline(token.tokens);
			const local = localTarget(token.href);
			if (local) return `<a href="#/f?p=${encodeURIComponent(local)}">${inner}</a>`;
			if (!SAFE_LINK.test(token.href)) return inner;
			return `<a href="${escapeHtml(token.href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
		},
		image(token) {
			const local = localTarget(token.href);
			const src = local ? rawUrl(local) : /^(https?:|data:image\/)/i.test(token.href) ? token.href : null;
			return src
				? `<img src="${escapeHtml(src)}" alt="${escapeHtml(token.text)}" loading="lazy">`
				: escapeHtml(token.text);
		},
	},
});

const md = text => marked.parse(String(text ?? ""));

/** User/developer text: `<tag>…</tag>` segments (system reminders, injected notes) render as
 * their own container with the tags hidden — raw angle brackets read as broken markdown. */
function mdUserText(text) {
	const src = String(text ?? "");
	const re = /<([A-Za-z][\w-]*)>([\s\S]*?)<\/\1>/g;
	let out = "";
	let last = 0;
	for (let m = re.exec(src); m; m = re.exec(src)) {
		out += md(src.slice(last, m.index));
		out += `<div class="tagged"><span class="tag-name">${escapeHtml(m[1])}</span><div class="tag-body">${md(m[2])}</div></div>`;
		last = m.index + m[0].length;
	}
	return out + md(src.slice(last));
}

// ───────────────────────────── toasts, sheets, dialogs ─────────────────────────────
const toastHost = h("div", { class: "toasts", "aria-live": "polite" });
document.body.append(toastHost);

function toast(message, kind = "", ms = 4500) {
	const text = String(message);
	const el = h(
		"div",
		{ class: `toast ${kind}`, role: "status", onclick: () => el.remove() },
		text.length > 600 ? `${text.slice(0, 600)}…` : text,
	);
	toastHost.append(el);
	if (ms) setTimeout(() => el.remove(), ms);
	return el;
}

/** Bottom sheet. `body`/`footer` are nodes or arrays; returns { el, close, body }. */
function openSheet({ title, body, footer, full, onClose }) {
	const bodyEl = h("div", { class: "body" }, body);
	const closeBtn = h("button", { class: "btn ghost icon", "aria-label": "Close", text: "✕", onclick: () => close() });
	const sheet = h(
		"div",
		{ class: `sheet${full ? " full" : ""}`, role: "dialog", "aria-modal": "true", "aria-label": title },
		h("header", {}, h("h2", { text: title }), closeBtn),
		bodyEl,
		footer ? h("footer", {}, footer) : null,
	);
	const scrim = h("div", { class: "scrim", onclick: e => e.target === scrim && close() }, sheet);
	const onKey = e => e.key === "Escape" && close();
	let closed = false;
	function close() {
		if (closed) return;
		closed = true;
		document.removeEventListener("keydown", onKey);
		scrim.remove();
		onClose?.();
	}
	document.addEventListener("keydown", onKey);
	document.body.append(scrim);
	return { el: sheet, body: bodyEl, close };
}

function confirmSheet(title, message, { yes = "Confirm", danger = false } = {}) {
	return new Promise(resolve => {
		let answered = false;
		const done = value => {
			answered = true;
			sheet.close();
			resolve(value);
		};
		const sheet = openSheet({
			title,
			body: h("div", { text: message, style: { whiteSpace: "pre-wrap" } }),
			footer: [
				h("button", { class: "btn", text: "Cancel", onclick: () => done(false) }),
				h("button", { class: `btn ${danger ? "danger" : "primary"}`, text: yes, onclick: () => done(true) }),
			],
			onClose: () => !answered && resolve(false),
		});
	});
}

function promptSheet(title, { value = "", multiline = false, placeholder = "", ok = "OK" } = {}) {
	return new Promise(resolve => {
		let answered = false;
		const input = multiline
			? h("textarea", { class: "input", value, placeholder, rows: 6 })
			: h("input", { class: "input", value, placeholder, enterKeyHint: "done" });
		const done = v => {
			answered = true;
			sheet.close();
			resolve(v);
		};
		const sheet = openSheet({
			title,
			body: input,
			footer: [
				h("button", { class: "btn", text: "Cancel", onclick: () => done(null) }),
				h("button", { class: "btn primary", text: ok, onclick: () => done(input.value) }),
			],
			onClose: () => !answered && resolve(null),
		});
		if (!multiline) input.addEventListener("keydown", e => e.key === "Enter" && done(input.value));
		setTimeout(() => input.focus(), 50);
	});
}

// ───────────────────────────── API ─────────────────────────────
class AuthError extends Error {}

async function api(path, { method = "GET", body, raw } = {}) {
	const headers = { "x-rabid-web": "1" };
	let payload = raw;
	if (body !== undefined) {
		headers["content-type"] = "application/json";
		payload = JSON.stringify(body);
	}
	const res = await fetch(path, { method, headers, body: payload, credentials: "same-origin" });
	if (res.status === 401) throw new AuthError("unauthorized");
	const data = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
	return data;
}

let info = { home: "", cwd: "", host: "", version: "" };

// ───────────────────────────── websocket bridge ─────────────────────────────
class Conn {
	constructor(workerId, handlers) {
		this.workerId = workerId;
		this.handlers = handlers;
		this.pending = new Map();
		this.seq = null;
		this.reqCounter = 0;
		this.clientId = Math.random().toString(36).slice(2, 8);
		this.closedByUs = false;
		this.attempt = 0;
		this.ws = null;
		this.onVisible = () => {
			if (document.visibilityState === "visible") this.probe();
		};
		document.addEventListener("visibilitychange", this.onVisible);
		addEventListener("online", this.onVisible);
		this.connect();
	}

	get open() {
		return this.ws?.readyState === WebSocket.OPEN;
	}

	connect() {
		const scheme = location.protocol === "https:" ? "wss" : "ws";
		const ws = new WebSocket(
			`${scheme}://${location.host}/ws/${this.workerId}${this.seq === null ? "" : `?since=${this.seq}`}`,
		);
		this.ws = ws;
		ws.onopen = () => {
			this.attempt = 0;
			this.handlers.onState?.("open");
		};
		ws.onmessage = ev => {
			let msg;
			try {
				msg = JSON.parse(ev.data);
			} catch {
				return;
			}
			let frame = msg;
			if (msg && msg.f !== undefined && typeof msg.s === "number") {
				this.seq = Math.max(this.seq ?? 0, msg.s);
				frame = msg.f;
			}
			if (frame.type === "web_hello" && this.seq === null) this.seq = frame.seq;
			if (frame.type === "response" && frame.id && this.pending.has(frame.id)) {
				const { resolve, reject, timer } = this.pending.get(frame.id);
				this.pending.delete(frame.id);
				clearTimeout(timer);
				if (frame.success) resolve(frame.data);
				else reject(Object.assign(new Error(frame.error || "command failed"), { code: frame.code }));
				return;
			}
			this.handlers.onFrame(frame);
		};
		ws.onclose = () => {
			if (this.ws !== ws) return;
			for (const { reject, timer } of this.pending.values()) {
				clearTimeout(timer);
				reject(new Error("disconnected"));
			}
			this.pending.clear();
			if (this.closedByUs) return;
			this.handlers.onState?.("closed");
			const delay = Math.min(5000, 400 * 2 ** this.attempt++);
			setTimeout(() => !this.closedByUs && this.ws === ws && this.connect(), delay);
		};
	}

	/** After the tab returns from the background iOS may have silently dropped the socket. */
	async probe() {
		if (this.closedByUs) return;
		if (!this.open) {
			this.ws?.close();
			this.ws = null;
			this.connect();
			return;
		}
		try {
			await this.request({ type: "get_state" }, 4000);
		} catch {
			const old = this.ws;
			this.ws = null;
			old?.close();
			this.connect();
		}
	}

	send(obj) {
		if (!this.open) throw new Error("not connected");
		this.ws.send(JSON.stringify(obj));
	}

	/** Send an RPC command, resolve with its `data`. `timeout` 0 disables the timer. */
	request(cmd, timeout = 60000) {
		return new Promise((resolve, reject) => {
			const id = `${this.clientId}-${++this.reqCounter}`;
			const timer = timeout
				? setTimeout(() => {
						this.pending.delete(id);
						reject(new Error(`${cmd.type} timed out`));
					}, timeout)
				: undefined;
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.send({ ...cmd, id });
			} catch (error) {
				this.pending.delete(id);
				clearTimeout(timer);
				reject(error);
			}
		});
	}

	close() {
		this.closedByUs = true;
		document.removeEventListener("visibilitychange", this.onVisible);
		removeEventListener("online", this.onVisible);
		this.ws?.close();
	}
}

// ───────────────────────────── images ─────────────────────────────
/** Downscale to keep each RPC frame well under its 1 MiB cap. */
async function toImageContent(file) {
	const bitmap = await createImageBitmap(file);
	const scale = Math.min(1, 1568 / Math.max(bitmap.width, bitmap.height));
	const canvas = document.createElement("canvas");
	canvas.width = Math.round(bitmap.width * scale);
	canvas.height = Math.round(bitmap.height * scale);
	canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
	for (const quality of [0.85, 0.7, 0.55, 0.4]) {
		const blob = await new Promise(res => canvas.toBlob(res, "image/jpeg", quality));
		if (blob && blob.size <= 380_000) return blobToImage(blob);
	}
	throw new Error("image too large even after compression");
}

async function blobToImage(blob) {
	const url = await new Promise((res, rej) => {
		const reader = new FileReader();
		reader.onload = () => res(reader.result);
		reader.onerror = () => rej(reader.error);
		reader.readAsDataURL(blob);
	});
	return { type: "image", mimeType: blob.type, data: String(url).split(",")[1], preview: String(url) };
}

// ───────────────────────────── theme ─────────────────────────────
function applyTheme() {
	const pref = localStorage.getItem("rabid-theme");
	if (pref === "dark" || pref === "light") document.documentElement.dataset.theme = pref;
	else delete document.documentElement.dataset.theme;
}
applyTheme();

function cycleTheme() {
	const order = ["auto", "dark", "light"];
	const cur = localStorage.getItem("rabid-theme") || "auto";
	const next = order[(order.indexOf(cur) + 1) % order.length];
	if (next === "auto") localStorage.removeItem("rabid-theme");
	else localStorage.setItem("rabid-theme", next);
	applyTheme();
	toast(`Theme: ${next}`, "", 1200);
}

// iOS keyboards overlay the layout viewport; track the visual viewport so the composer stays visible.
if (window.visualViewport) {
	const fit = () => {
		app.style.height = `${visualViewport.height}px`;
		if (document.activeElement && /TEXTAREA|INPUT/.test(document.activeElement.tagName)) scrollTo(0, 0);
	};
	visualViewport.addEventListener("resize", fit);
	visualViewport.addEventListener("scroll", fit);
	fit();
}

// ───────────────────────────── router ─────────────────────────────
let teardown = null;

function route() {
	teardown?.();
	teardown = null;
	app.replaceChildren();
	const hash = location.hash.replace(/^#/, "") || "/";
	const [pathPart, query = ""] = hash.split("?");
	const params = new URLSearchParams(query);
	let view;
	const workerMatch = /^\/w\/([\w-]+)$/.exec(pathPart);
	if (workerMatch) view = renderChat(workerMatch[1]);
	else if (pathPart === "/f") view = renderFiles(params.get("p") || info.cwd || info.home, params.get("from"));
	else view = renderHome(params.get("tab"));
	teardown = view?.dispose ?? null;
}

const go = hash => {
	location.hash = hash;
};

async function boot() {
	try {
		info = await api("/api/info");
	} catch (error) {
		if (error instanceof AuthError) return renderLogin();
		app.append(h("div", { class: "empty" }, `Cannot reach the server: ${error.message}`));
		return;
	}
	addEventListener("hashchange", route);
	route();
}

function renderLogin() {
	const input = h("input", {
		class: "input",
		type: "password",
		placeholder: "Access token",
		autocomplete: "current-password",
		autofocus: true,
	});
	const error = h("div", { class: "err-text" });
	const submit = async () => {
		try {
			await api("/api/login", { method: "POST", body: { token: input.value.trim() } });
			location.reload();
		} catch (e) {
			error.textContent = e.message;
		}
	};
	input.addEventListener("keydown", e => e.key === "Enter" && submit());
	app.replaceChildren(
		h(
			"div",
			{ class: "login col" },
			h("h1", { text: "rabid" }),
			h("div", {
				class: "muted",
				text: "Enter the access token printed by `rabid web` (also stored in ~/.rabid/agent/web-token).",
			}),
			input,
			error,
			h("button", { class: "btn primary", text: "Unlock", onclick: submit }),
		),
	);
}

// ───────────────────────────── home ─────────────────────────────
function renderHome(initialTab) {
	let tab = ["running", "resume", "new"].includes(initialTab) ? initialTab : "running";
	let workers = [];
	let sessions = null;
	let sessionQuery = "";
	let disposed = false;
	const content = h("div", { class: "page" });
	const tabsEl = h("div", { class: "tabs", role: "tablist" });

	const setTab = t => {
		tab = t;
		draw();
	};

	async function loadWorkers() {
		try {
			workers = (await api("/api/workers")).workers;
		} catch (error) {
			if (error instanceof AuthError) return renderLogin();
			toast(error.message, "err");
		}
		if (!disposed && tab === "running") drawContent();
	}

	async function loadSessions() {
		try {
			sessions = (await api("/api/sessions?limit=300")).sessions;
		} catch (error) {
			toast(error.message, "err");
			sessions = [];
		}
		if (!disposed && tab !== "running") drawContent();
	}

	function drawTabs() {
		tabsEl.replaceChildren(
			...[
				["running", `Running${workers.length ? ` (${workers.length})` : ""}`],
				["resume", "Resume"],
				["new", "New"],
			].map(([id, label]) =>
				h("button", {
					role: "tab",
					class: tab === id ? "on" : "",
					"aria-selected": tab === id,
					text: label,
					onclick: () => setTab(id),
				}),
			),
		);
	}

	function statusBadge(w) {
		if (w.status === "exited") return h("span", { class: "badge err", text: "exited" });
		if (w.status === "starting") return h("span", { class: "badge warn", text: "starting" });
		return w.streaming
			? h("span", { class: "badge ok", text: "working" })
			: h("span", { class: "badge", text: "idle" });
	}

	function drawContent() {
		drawTabs();
		if (tab === "running") {
			content.replaceChildren(
				workers.length
					? h(
							"div",
							{ class: "list" },
							workers.map(w =>
								h(
									"div",
									{ class: "row" },
									h(
										"button",
										{ class: "item grow", onclick: () => go(`/w/${w.id}`) },
										h(
											"div",
											{ class: "grow" },
											h("div", { class: "title trunc", text: w.title || basename(w.cwd) }),
											h("div", {
												class: "meta trunc",
												text: `${shortPath(w.cwd, info.home)} · ${w.model || "…"}`,
											}),
										),
										statusBadge(w),
									),
									h("button", {
										class: "btn danger icon",
										"aria-label": "Stop agent process",
										text: "■",
										onclick: async () => {
											if (
												!(await confirmSheet(
													"Stop agent?",
													`Kill the agent process in ${shortPath(w.cwd, info.home)}. The session stays on disk and can be resumed.`,
													{ yes: "Stop", danger: true },
												))
											)
												return;
											await api(`/api/workers/${w.id}`, { method: "DELETE" }).catch(e =>
												toast(e.message, "err"),
											);
											loadWorkers();
										},
									}),
								),
							),
						)
					: h(
							"div",
							{ class: "empty" },
							"No agent processes running.",
							h("br"),
							h("button", {
								class: "btn primary",
								style: { marginTop: "12px" },
								text: "Start a session",
								onclick: () => setTab("new"),
							}),
						),
			);
		} else if (tab === "resume") {
			const search = h("input", {
				class: "input",
				type: "search",
				placeholder: "Search sessions…",
				value: sessionQuery,
				oninput: e => {
					sessionQuery = e.target.value;
					drawList();
				},
			});
			const list = h("div", { class: "list" });
			const drawList = () => {
				if (sessions === null) return list.replaceChildren(h("div", { class: "empty", text: "Loading sessions…" }));
				const q = sessionQuery.toLowerCase();
				const shown = sessions
					.filter(s => !q || `${s.title || ""} ${s.firstMessage} ${s.cwd}`.toLowerCase().includes(q))
					.slice(0, 120);
				if (!shown.length)
					return list.replaceChildren(
						h("div", {
							class: "empty",
							text: sessions.length
								? "No sessions match."
								: "No saved sessions yet. Start one from the New tab.",
						}),
					);
				list.replaceChildren(
					...shown.map(s =>
						h(
							"button",
							{ class: "item", onclick: () => resumeSession(s) },
							h(
								"div",
								{ class: "grow" },
								h("div", { class: "title trunc", text: s.title || s.firstMessage || "(empty session)" }),
								h("div", {
									class: "meta trunc",
									text: `${shortPath(s.cwd, info.home)} · ${s.messageCount} msgs · ${ago(s.modified)}`,
								}),
							),
							s.status && s.status !== "complete" && s.status !== "unknown"
								? h("span", { class: `badge ${s.status === "error" ? "err" : "warn"}`, text: s.status })
								: null,
						),
					),
				);
			};
			content.replaceChildren(search, h("div", { style: { height: "10px" } }), list);
			drawList();
			if (sessions === null) loadSessions();
		} else {
			drawNewForm();
		}
	}

	async function resumeSession(s) {
		const running = workers.find(w => w.sessionFile === s.path && w.status !== "exited");
		if (running) return go(`/w/${running.id}`);
		await startWorker(
			{ cwd: s.cwd || undefined, resume: s.path },
			`Resuming “${s.title || s.firstMessage || "session"}”…`,
		);
	}

	async function startWorker(body, message) {
		const t = toast(message || "Starting agent…", "", 0);
		try {
			const { worker } = await api("/api/workers", { method: "POST", body });
			t.remove();
			go(`/w/${worker.id}`);
		} catch (error) {
			t.remove();
			toast(`Could not start agent: ${error.message}`, "err", 9000);
		}
	}

	function drawNewForm() {
		const recent = [...new Set((sessions || []).map(s => s.cwd).filter(Boolean))].slice(0, 8);
		const cwdInput = h("input", {
			class: "input",
			value: localStorage.getItem("rabid-last-cwd") || info.cwd,
			autocapitalize: "off",
			autocorrect: "off",
			spellcheck: false,
		});
		const model = h("input", {
			class: "input",
			placeholder: "default (e.g. provider/model-id)",
			autocapitalize: "off",
			autocorrect: "off",
			spellcheck: false,
		});
		const approval = h(
			"select",
			{ class: "select" },
			h("option", { value: "", text: "Default (from config)" }),
			...["always-ask", "write", "yolo"].map(v => h("option", { value: v, text: v })),
		);
		const cont = h("input", { type: "checkbox" });
		const extra = h("input", {
			class: "input",
			placeholder: "extra CLI flags, space-separated",
			autocapitalize: "off",
			autocorrect: "off",
			spellcheck: false,
		});
		content.replaceChildren(
			h(
				"div",
				{ class: "col" },
				h(
					"label",
					{ class: "field" },
					"Project directory",
					h(
						"div",
						{ class: "row" },
						h("div", { class: "grow" }, cwdInput),
						h("button", {
							class: "btn",
							text: "Browse",
							onclick: () => pickFolder(cwdInput.value, p => (cwdInput.value = p)),
						}),
					),
				),
				recent.length
					? h(
							"div",
							{ class: "row", style: { flexWrap: "wrap" } },
							recent.map(c =>
								h("button", {
									class: "chip",
									text: shortPath(c, info.home),
									onclick: () => (cwdInput.value = c),
								}),
							),
						)
					: null,
				h("label", { class: "field" }, "Model (optional)", model),
				h("label", { class: "field" }, "Tool approval", approval),
				h("label", { class: "switch" }, h("span", { text: "Continue the newest session in this directory" }), cont),
				h("label", { class: "field" }, "Extra flags (optional)", extra),
				h("button", {
					class: "btn primary",
					text: "Start session",
					onclick: () => {
						const cwd = cwdInput.value.trim();
						localStorage.setItem("rabid-last-cwd", cwd);
						startWorker({
							cwd,
							model: model.value.trim() || undefined,
							approvalMode: approval.value || undefined,
							continue: cont.checked || undefined,
							args: extra.value.trim() ? extra.value.trim().split(/\s+/) : undefined,
						});
					},
				}),
			),
		);
		if (sessions === null) loadSessions();
	}

	function draw() {
		drawContent();
		if (tab === "running") loadWorkers();
	}

	const refresh = h("button", {
		class: "btn ghost icon",
		"aria-label": "Refresh",
		text: "↻",
		onclick: () => (tab === "running" ? loadWorkers() : ((sessions = null), drawContent(), loadSessions())),
	});
	app.append(
		h(
			"div",
			{ class: "bar" },
			h(
				"div",
				{ class: "grow", style: { paddingLeft: "8px" } },
				h("h1", { text: "rabid" }),
				h("div", { class: "sub trunc", text: `${info.host} · v${info.version}` }),
			),
			h("button", {
				class: "btn ghost icon",
				"aria-label": "Files",
				text: "📁",
				onclick: () => go(`/f?p=${encodeURIComponent(info.cwd || info.home)}`),
			}),
			h("button", { class: "btn ghost icon", "aria-label": "Theme", text: "◐", onclick: cycleTheme }),
			refresh,
		),
		tabsEl,
		content,
	);
	draw();
	const timer = setInterval(() => tab === "running" && loadWorkers(), 4000);
	return {
		dispose() {
			disposed = true;
			clearInterval(timer);
		},
	};
}

// ───────────────────────────── folder picker & files ─────────────────────────────
function pickFolder(start, onPick) {
	let current = start || info.home;
	const pathBar = h("div", { class: "pathbar" });
	const list = h("div", { class: "list" });
	const sheet = openSheet({
		title: "Choose folder",
		full: true,
		body: [pathBar, list],
		footer: [
			h("button", { class: "btn", text: "Cancel", onclick: () => sheet.close() }),
			h("button", {
				class: "btn primary",
				text: "Select this folder",
				onclick: () => (onPick(current), sheet.close()),
			}),
		],
	});
	async function load(p) {
		try {
			const data = await api(`/api/fs/list?path=${encodeURIComponent(p)}`);
			current = data.path;
			pathBar.textContent = current;
			fill(
				list,
				data.parent ? h("button", { class: "item", onclick: () => load(data.parent) }, "⬆︎ ..") : null,
				...data.entries
					.filter(e => e.type === "dir")
					.map(e =>
						h(
							"button",
							{ class: "item", onclick: () => load(`${current === "/" ? "" : current}/${e.name}`) },
							"📁 ",
							e.name,
						),
					),
			);
		} catch (error) {
			toast(error.message, "err");
		}
	}
	load(current);
}

function renderFiles(startPath, from) {
	let dir = startPath;
	const pathBar = h("div", { class: "pathbar" });
	const list = h("div", { class: "list" });
	const upload = h("input", { type: "file", multiple: true, class: "hidden" });
	let showHidden = localStorage.getItem("rabid-hidden") === "1";

	async function load(p) {
		try {
			const data = await api(`/api/fs/list?path=${encodeURIComponent(p)}`);
			dir = data.path;
			history.replaceState(
				null,
				"",
				`#/f?p=${encodeURIComponent(dir)}${from ? `&from=${encodeURIComponent(from)}` : ""}`,
			);
			pathBar.textContent = dir;
			const entries = data.entries.filter(e => showHidden || !e.name.startsWith("."));
			fill(
				list,
				data.parent ? h("button", { class: "item", onclick: () => load(data.parent) }, "⬆︎ ..") : null,
				...entries.map(e =>
					h(
						"button",
						{
							class: "item",
							onclick: () =>
								e.type === "dir"
									? load(`${dir === "/" ? "" : dir}/${e.name}`)
									: openFile(`${dir === "/" ? "" : dir}/${e.name}`, e),
						},
						h("span", { text: e.type === "dir" ? "📁" : "📄" }),
						h(
							"div",
							{ class: "grow" },
							h("div", { class: "title trunc", text: e.name }),
							e.type === "dir"
								? null
								: h("div", { class: "meta", text: `${fmtBytes(e.size)} · ${ago(e.mtime)}` }),
						),
					),
				),
				entries.length ? null : h("div", { class: "empty", text: "Empty folder." }),
			);
		} catch (error) {
			toast(error.message, "err");
		}
	}

	function openFile(file, entry) {
		const isImage = /\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(file);
		const body = h("div", { class: "col" }, h("div", { class: "pathbar", text: file }));
		const footer = [h("a", { class: "btn", href: rawUrl(file, true), text: "Download" })];
		const sheet = openSheet({ title: basename(file), full: true, body, footer });
		if (isImage) {
			body.append(h("img", { src: rawUrl(file), style: { maxWidth: "100%", borderRadius: "8px" } }));
			return;
		}
		api(`/api/fs/text?path=${encodeURIComponent(file)}`)
			.then(data => {
				const area = h("textarea", {
					class: "input",
					value: data.text,
					rows: 18,
					spellcheck: false,
					style: { minHeight: "50dvh" },
				});
				body.append(area);
				footer.unshift(
					h("button", {
						class: "btn primary",
						text: "Save",
						onclick: async () => {
							try {
								await api(`/api/fs/raw?path=${encodeURIComponent(file)}`, { method: "PUT", raw: area.value });
								toast("Saved", "", 1500);
							} catch (error) {
								toast(error.message, "err");
							}
						},
					}),
				);
				sheet.el.querySelector("footer")?.replaceChildren(...footer);
			})
			.catch(error => body.append(h("div", { class: "muted", text: `Preview unavailable: ${error.message}` })));
	}

	upload.addEventListener("change", async () => {
		for (const file of upload.files) {
			try {
				await api(`/api/fs/raw?path=${encodeURIComponent(`${dir === "/" ? "" : dir}/${file.name}`)}`, {
					method: "PUT",
					raw: file,
				});
				toast(`Uploaded ${file.name}`, "", 1500);
			} catch (error) {
				toast(`${file.name}: ${error.message}`, "err");
			}
		}
		upload.value = "";
		load(dir);
	});

	app.append(
		h(
			"div",
			{ class: "bar" },
			h("button", {
				class: "btn ghost icon",
				"aria-label": "Back",
				text: "‹",
				onclick: () => (from ? go(from) : go("/")),
			}),
			h("div", { class: "grow" }, h("h1", { text: "Files" })),
			h("button", {
				class: "btn ghost icon",
				"aria-label": "Toggle hidden files",
				text: "·.",
				onclick: () => {
					showHidden = !showHidden;
					localStorage.setItem("rabid-hidden", showHidden ? "1" : "0");
					load(dir);
				},
			}),
		),
		h(
			"div",
			{ class: "page" },
			h(
				"div",
				{ class: "col" },
				pathBar,
				h(
					"div",
					{ class: "row", style: { flexWrap: "wrap" } },
					h("button", { class: "btn small", text: "Upload", onclick: () => upload.click() }),
					h("button", {
						class: "btn small",
						text: "New folder",
						onclick: async () => {
							const name = await promptSheet("New folder", { placeholder: "name" });
							if (!name) return;
							await api(`/api/fs/mkdir?path=${encodeURIComponent(`${dir === "/" ? "" : dir}/${name}`)}`, {
								method: "POST",
							}).catch(e => toast(e.message, "err"));
							load(dir);
						},
					}),
					h("button", {
						class: "btn small",
						text: "New file",
						onclick: async () => {
							const name = await promptSheet("New file", { placeholder: "name.txt" });
							if (!name) return;
							await api(`/api/fs/raw?path=${encodeURIComponent(`${dir === "/" ? "" : dir}/${name}`)}`, {
								method: "PUT",
								raw: "",
							}).catch(e => toast(e.message, "err"));
							load(dir);
						},
					}),
					h("button", {
						class: "btn small primary",
						text: "Session here",
						onclick: async () => {
							try {
								const { worker } = await api("/api/workers", { method: "POST", body: { cwd: dir } });
								go(`/w/${worker.id}`);
							} catch (error) {
								toast(error.message, "err");
							}
						},
					}),
				),
				list,
				upload,
			),
		),
	);
	load(dir);
	return {};
}

// ───────────────────────────── transcript rendering ─────────────────────────────
function textOf(content) {
	if (typeof content === "string") return content;
	return (content || [])
		.filter(c => c.type === "text")
		.map(c => c.text)
		.join("\n");
}

function messageImages(content) {
	if (!Array.isArray(content)) return null;
	const imgs = content.filter(c => c.type === "image");
	if (!imgs.length) return null;
	return h(
		"div",
		{ class: "message-images" },
		imgs.map(i => h("img", { class: "message-image", src: `data:${i.mimeType};base64,${i.data}` })),
	);
}

// Terminal output carries ANSI escapes; render SGR colors as spans and drop every other control sequence.
const ANSI_BASE = [
	"#1e1e1e",
	"#cd3131",
	"#0dbc79",
	"#e5e510",
	"#2472c8",
	"#bc3fbc",
	"#11a8cd",
	"#cccccc",
	"#666666",
	"#f14c4c",
	"#23d18b",
	"#f5f543",
	"#3b8eea",
	"#d670d6",
	"#29b8db",
	"#ffffff",
];
const ESC = String.fromCharCode(27);
const ANSI_OTHER = new RegExp(`${ESC}(?:\\][^\\u0007${ESC}]*(?:\\u0007|${ESC}\\\\)|\\[[0-9;?]*[ -/]*[@-ln-~])`, "g");
const ANSI_SGR = new RegExp(`${ESC}\\[([0-9;]*)m`, "g");

function ansi256(n) {
	if (n < 16) return ANSI_BASE[n];
	if (n >= 232) {
		const v = 8 + (n - 232) * 10;
		return `rgb(${v},${v},${v})`;
	}
	const i = n - 16;
	const c = k => (k === 0 ? 0 : 55 + k * 40);
	return `rgb(${c(Math.floor(i / 36))},${c(Math.floor(i / 6) % 6)},${c(i % 6)})`;
}

function stripAnsi(text) {
	return String(text).replace(ANSI_OTHER, "").replace(ANSI_SGR, "");
}

function ansiNodes(text) {
	const clean = String(text).replace(ANSI_OTHER, "");
	const out = [];
	let style = {};
	let last = 0;
	const flush = end => {
		if (end > last) {
			const chunk = clean.slice(last, end);
			out.push(Object.keys(style).length ? h("span", { style: { ...style }, text: chunk }) : chunk);
		}
	};
	for (const m of clean.matchAll(ANSI_SGR)) {
		flush(m.index);
		last = m.index + m[0].length;
		const codes = m[1] === "" ? [0] : m[1].split(";").map(Number);
		for (let i = 0; i < codes.length; i++) {
			const c = codes[i];
			if (c === 0) style = {};
			else if (c === 1) style.fontWeight = "700";
			else if (c === 2) style.opacity = "0.65";
			else if (c === 22) {
				delete style.fontWeight;
				delete style.opacity;
			} else if (c >= 30 && c <= 37) style.color = ANSI_BASE[c - 30];
			else if (c >= 90 && c <= 97) style.color = ANSI_BASE[c - 90 + 8];
			else if (c === 39) delete style.color;
			else if (c === 38 && codes[i + 1] === 5) {
				style.color = ansi256(codes[i + 2] ?? 7);
				i += 2;
			} else if (c === 38 && codes[i + 1] === 2) {
				style.color = `rgb(${codes[i + 2] ?? 0},${codes[i + 3] ?? 0},${codes[i + 4] ?? 0})`;
				i += 4;
			}
		}
	}
	flush(clean.length);
	return out;
}

function collapsedOutput(text, maxLines = 12) {
	const lines = String(text).split("\n");
	const pre = h("pre", {}, ansiNodes(lines.slice(0, maxLines).join("\n")));
	if (lines.length <= maxLines) return pre;
	const more = h("button", {
		class: "btn small ghost",
		text: `… ${lines.length - maxLines} more lines`,
		onclick: () => {
			pre.replaceChildren(...ansiNodes(text));
			more.remove();
		},
	});
	return h("div", {}, pre, more);
}

// ───────────────────────────── chat & split views ─────────────────────────────
function renderChat(workerId) {
	const host = new SplitHost(workerId);
	return { dispose: () => host.dispose() };
}

const MAX_SPLIT_PANES = 4;
const splitKey = workerId => `rabid-split:${workerId}`;

function loadSplitLayout(workerId) {
	try {
		const tree = JSON.parse(localStorage.getItem(splitKey(workerId)) || "null");
		if (!tree || (tree.t !== "pane" && tree.t !== "split")) return null;
		return tree;
	} catch {
		return null;
	}
}

function saveSplitLayout(workerId, tree) {
	try {
		// `parent` pointers are render-time wiring and cyclic (a pane points back at
		// its split); persistence keeps structure only.
		localStorage.setItem(splitKey(workerId), JSON.stringify(tree, (k, v) => (k === "parent" ? undefined : v)));
	} catch {
		// private mode / quota: the layout just does not persist
	}
}

/**
 * Per-conversation split layout: a tree of pane nodes (`{t:"pane", w}`) and
 * split nodes (`{t:"split", d:"h"|"v", r, a, b}`), persisted under the root
 * conversation's worker id so reopening it restores the arrangement. Each pane
 * mounts its own {@link Chat}; the server fans one worker's frames out to every
 * attached socket, so mirrored panes both stream live. Panes hold a worker id,
 * so each split view can sit in a different directory's conversation.
 */
class SplitHost {
	constructor(workerId) {
		this.workerId = workerId;
		this.chats = [];
		this.tree = loadSplitLayout(workerId) || { t: "pane", w: workerId };
		this.render();
	}

	get paneCount() {
		let n = 0;
		const walk = node => {
			if (node.t === "pane") n++;
			else {
				walk(node.a);
				walk(node.b);
			}
		};
		walk(this.tree);
		return n;
	}

	render() {
		for (const chat of this.chats) chat.dispose();
		this.chats = [];
		app.replaceChildren();
		this.mountNode(this.tree, app, null, true);
	}

	/**
	 * Build the DOM for `node` under `hostEl`. `touchesTop` marks panes whose bar
	 * sits at the top of the screen (root, or a horizontal split's full-height
	 * panes), so only those clear the notch safe area.
	 */
	mountNode(node, hostEl, parent, touchesTop) {
		node.parent = parent;
		if (node.t === "pane") {
			const el = h("div", { class: touchesTop ? "pane top" : "pane" });
			hostEl.append(el);
			if (node.w == null) this.mountPlaceholder(el, node);
			else this.chats.push(new Chat(node.w, this, el, node));
			return el;
		}
		const el = h("div", { class: `split ${node.d}` });
		hostEl.append(el);
		const aEl = this.mountNode(node.a, el, node, touchesTop);
		aEl.style.flex = `${node.r} 1 0%`;
		const divider = h("div", { class: "divider" });
		this.wireDivider(divider, el, aEl, node);
		el.append(divider);
		const bEl = this.mountNode(node.b, el, node, node.d === "h" ? touchesTop : false);
		bEl.style.flex = `${1 - node.r} 1 0%`;
		return el;
	}

	/** Drag (or double-tap to reset) the divider between two split children. */
	wireDivider(divider, el, aEl, node) {
		const apply = () => {
			aEl.style.flex = `${node.r} 1 0%`;
			const bEl = el.lastElementChild;
			if (bEl !== divider && bEl !== aEl) bEl.style.flex = `${1 - node.r} 1 0%`;
		};
		const reset = () => {
			node.r = 0.5;
			apply();
			saveSplitLayout(this.workerId, this.tree);
		};
		divider.addEventListener("dblclick", reset);
		divider.addEventListener("pointerdown", e => {
			e.preventDefault();
			try {
				divider.setPointerCapture(e.pointerId);
			} catch {
				// synthetic pointer with no active id: drag still tracks via the listeners
			}
			const rect = el.getBoundingClientRect();
			const horiz = node.d === "h";
			const total = horiz ? rect.width : rect.height;
			const move = ev => {
				const pos = (horiz ? ev.clientX : ev.clientY) - (horiz ? rect.left : rect.top);
				node.r = Math.min(0.85, Math.max(0.15, total ? pos / total : 0.5));
				apply();
			};
			const up = () => {
				divider.removeEventListener("pointermove", move);
				divider.removeEventListener("pointerup", up);
				divider.removeEventListener("pointercancel", up);
				saveSplitLayout(this.workerId, this.tree);
			};
			divider.addEventListener("pointermove", move);
			divider.addEventListener("pointerup", up);
			divider.addEventListener("pointercancel", up);
		});
	}

	/** Split the pane's conversation into two panes beside (h) or below (v) it.
	 * The new pane holds a *different* conversation (a running worker in another
	 * directory, else the newest saved session there) — never a mirror of this one. */
	async split(node, dir) {
		if (this.paneCount >= MAX_SPLIT_PANES) {
			toast(`Four panes is the maximum.`, "warn");
			return;
		}
		const chat = this.chats.find(c => c.node === node);
		const other = await this.pickOtherSession(chat?.worker?.cwd);
		this.replaceNode(node, { t: "split", d: dir, r: 0.5, a: { t: "pane", w: node.w }, b: { t: "pane", w: other } });
	}

	/** A conversation in a different directory: a running worker there, or a resumed session. */
	async pickOtherSession(cwd) {
		try {
			const { workers } = await api("/api/workers");
			const running = workers
				.filter(w => w.status !== "exited" && w.cwd !== cwd)
				.sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0));
			if (running.length) return running[0].id;
		} catch {
			// fall through to saved sessions
		}
		try {
			const { sessions } = await api("/api/sessions?limit=100");
			const other = sessions.find(s => s.cwd !== cwd);
			if (other) {
				const { worker } = await api("/api/workers", { method: "POST", body: { cwd: other.cwd, resume: other.path } });
				return worker.id;
			}
		} catch {
			// nothing elsewhere: the pane stays an empty placeholder
		}
		return null;
	}

	/** Collapse a pane back into its sibling. */
	closePane(node) {
		if (this.paneCount <= 1) return;
		const holder = node.parent;
		if (!holder || holder.t !== "split") return;
		this.replaceNode(holder, holder.a === node ? holder.b : holder.a);
	}

	/** Point this pane at another conversation (e.g. one in another directory). */
	retarget(node, workerId) {
		node.w = workerId;
		saveSplitLayout(this.workerId, this.tree);
		this.render();
	}

	/** Point this pane at a conversation in another directory: reuse a worker already running there, or start one. */
	openDirectory(node, cwdHint) {
		pickFolder(cwdHint || info.cwd || info.home, async cwd => {
			let workerId;
			try {
				const { workers } = await api("/api/workers");
				const running = workers.find(w => w.cwd === cwd && w.status !== "exited");
				workerId = running ? running.id : (await api("/api/workers", { method: "POST", body: { cwd } })).worker.id;
			} catch (error) {
				return toast(error.message, "err");
			}
			if (workerId !== node.w) this.retarget(node, workerId);
		});
	}

	/** A pane with no conversation yet: nothing to mirror, so offer to pick a directory. */
	mountPlaceholder(el, node) {
		el.append(
			h(
				"div",
				{ class: "empty pane-empty" },
				h("div", { text: "This pane has no conversation yet." }),
				h("button", { class: "btn primary", text: "Open a directory…", onclick: () => this.openDirectory(node) }),
			),
		);
	}

	replaceNode(target, replacement) {
		const parent = target.parent;
		if (parent) {
			if (parent.a === target) parent.a = replacement;
			else parent.b = replacement;
		} else this.tree = replacement;
		replacement.parent = parent;
		saveSplitLayout(this.workerId, this.tree);
		this.render();
	}

	dispose() {
		for (const chat of this.chats) chat.dispose();
	}
}

const TOOL_LIVE_THROTTLE_MS = 90;

class Chat {
	constructor(workerId, host, el, node) {
		this.workerId = workerId;
		/** The {@link SplitHost} owning this pane; split/close menu items call into it. */
		this.host = host || null;
		/** Pane element to render into (the `#app` root for an unsplit conversation). */
		this.el = el || app;
		/** This pane's layout node, so the host can split, close or retarget it. */
		this.node = node || { t: "pane", w: workerId, parent: null };
		// Live tok/s estimate from streamed deltas; the billed reading replaces it
		// at message end and persists between turns (lastTps).
		this.tps = { startMs: 0, chars: 0 };
		this.lastTps = null;
		this.lastEstTps = null;
		this.worker = null;
		this.state = null;
		this.entries = [];
		this.entryIndex = new Map();
		this.leafId = null;
		this.path = [];
		this.results = new Map();
		this.live = { msgs: [], tools: new Map() };
		this.sys = [];
		this.commands = [];
		this.queue = { steering: [], followUp: [], liveSteered: 0 };
		this.subagents = new Map();
		this.statuses = new Map();
		this.widgets = new Map();
		this.dialogs = new Map();
		this.attachments = [];
		// Plain Enter while the agent works uses this mode; Esc then Enter steers one message (see onKey).
		this.mode = localStorage.getItem("rabid-send-mode") || "followUp";
		/** Esc armed a one-shot steer for the message being typed; the next send steers, then this clears. */
		this.steerArmed = false;
		this.stick = true;
		this.shownFrom = 0;
		this.renderedIds = [];
		this.toolCards = new Map();
		this.fadedLines = new Set();
		this.running = false;
		this.compacting = false;
		this.retrying = null;
		this.exited = false;
		this.connState = "connecting";
		this.syncing = false;
		this.syncAgain = false;
		this.disposed = false;
		this.btwSheet = null;
		this.build();
		this.applyThinkingVisibility();
		this.conn = new Conn(workerId, {
			onFrame: f => this.onFrame(f),
			onState: s => {
				this.connState = s;
				this.drawChrome();
			},
		});
	}

	dispose() {
		this.disposed = true;
		this.conn.close();
		this.resizeObserver.disconnect();
		clearTimeout(this.renderTimer);
		for (const d of this.dialogs.values()) d.close();
	}

	// ── layout ──
	build() {
		this.hideThinking = localStorage.getItem("rabid-hide-thinking") === "1";
		this.thinkBtn = h("button", {
			class: "btn ghost icon",
			onclick: () => {
				this.hideThinking = !this.hideThinking;
				localStorage.setItem("rabid-hide-thinking", this.hideThinking ? "1" : "0");
				this.applyThinkingVisibility();
			},
		});
		this.titleEl = h("h1", { class: "trunc", text: "…" });
		this.subEl = h("div", { class: "sub trunc" });
		this.dotEl = h("span", { class: "dot" });
		this.statusEl = h("div", { class: "statusline" });
		this.ctxEl = h("div", { class: "ctxbar" }, h("i"));
		this.transcript = h("div", { class: "transcript", onscroll: () => this.onScroll() });
		this.entriesEl = h("div");
		this.liveEl = h("div");
		this.sysEl = h("div");
		// Always in the flow with reserved height: toggling it while pinned to the
		// bottom would make the transcript jump up and down between message batches.
		this.typingEl = h("div", { class: "typing" });
		this.moreBtn = h(
			"div",
			{ class: "loadmore hidden" },
			h("button", { class: "btn small", text: "Load earlier messages", onclick: () => this.loadEarlier() }),
		);
		this.jumpBtn = h("button", {
			class: "btn small primary jump hidden",
			text: "↓ Latest",
			onclick: () => this.scrollBottom(true),
		});
		this.transcript.append(this.moreBtn, this.entriesEl, this.liveEl, this.typingEl, this.sysEl, this.jumpBtn);
		// Images, React tool cards and markdown settle after insertion; follow them while pinned to the bottom.
		this.resizeObserver = new ResizeObserver(() => this.scrollBottom());
		for (const el of [this.entriesEl, this.liveEl, this.sysEl]) this.resizeObserver.observe(el);
		this.queueEl = h("div", { class: "strip hidden" });
		this.widgetEl = h("div", { class: "widgets hidden" });
		this.bannerEl = h("div", { class: "strip hidden" });
		this.attachEl = h("div", { class: "attachments hidden" });
		this.slashEl = h("div", { class: "slashmenu hidden" });
		this.modeEl = h("div", { class: "seg hidden", role: "group", "aria-label": "While the agent is working" });
		this.input = h("textarea", {
			rows: 1,
			placeholder: "Message, /command, or !shell",
			enterKeyHint: isTouch ? "enter" : "send",
			autocapitalize: "sentences",
			"aria-label": "Message",
			oninput: () => this.onInput(),
			onkeydown: e => this.onKey(e),
			onpaste: e => this.onPaste(e),
		});
		this.sendBtn = h("button", {
			class: "btn primary round",
			"aria-label": "Send",
			text: "↑",
			onclick: () => this.submit(),
		});
		this.stopBtn = h("button", {
			class: "btn danger round hidden",
			"aria-label": "Stop",
			text: "■",
			onclick: () => this.abort(),
		});
		this.fileInput = h("input", {
			type: "file",
			accept: "image/*",
			multiple: true,
			class: "hidden",
			onchange: () => this.pickImages(),
		});
		this.composer = h(
			"div",
			{ class: "composer" },
			this.slashEl,
			this.attachEl,
			this.modeEl,
			h(
				"div",
				{ class: "inputrow" },
				h("button", {
					class: "btn round",
					"aria-label": "Attach image",
					text: "＋",
					onclick: () => this.fileInput.click(),
				}),
				this.input,
				this.stopBtn,
				this.sendBtn,
			),
			this.fileInput,
		);
		this.el.append(
			h(
				"div",
				{ class: "bar" },
				h("button", { class: "btn ghost icon", "aria-label": "Back", text: "‹", onclick: () => go("/") }),
				h(
					"div",
					{ class: "grow", onclick: () => this.openSessionMenu(), style: { cursor: "pointer" } },
					this.titleEl,
					h("div", { class: "row", style: { gap: "6px" } }, this.dotEl, this.subEl),
				),
				this.thinkBtn,
				h("button", { class: "btn ghost icon", "aria-label": "Menu", text: "☰", onclick: () => this.openMenu() }),
			),
			this.statusEl,
			this.ctxEl,
			this.transcript,
			this.queueEl,
			this.widgetEl,
			this.bannerEl,
			this.composer,
		);
		this.drawChrome();
	}

	onScroll() {
		const t = this.transcript;
		this.stick = t.scrollHeight - t.scrollTop - t.clientHeight < 90;
		this.jumpBtn.classList.toggle("hidden", this.stick);
	}

	applyThinkingVisibility() {
		for (const d of this.transcript.querySelectorAll("details.thinking")) d.open = !this.hideThinking;
		// Tools read as expanded whenever thinking is shown: one glance, full context.
		for (const { el } of this.toolCards.values()) this.setToolCardExpanded(el, !this.hideThinking);
		this.thinkBtn.textContent = this.hideThinking ? "💭̸" : "💭";
		this.thinkBtn.setAttribute("aria-label", this.hideThinking ? "Show thinking" : "Hide thinking");
		this.thinkBtn.setAttribute("aria-pressed", String(!this.hideThinking));
	}

	/** Open or close one tool card's head. Retries on a timer: React attaches the head a
	 * tick after the element connects, and rAF frames are scarce while a turn streams. */
	setToolCardExpanded(el, open, tries = 0) {
		const head = el.querySelector(".tv-head");
		if (head && head.getAttribute("aria-expanded") === String(open)) return;
		head?.click();
		if (tries < 40) setTimeout(() => this.setToolCardExpanded(el, open, tries + 1), 50);
	}

	/** Fade inserted lines in once per key: streaming rebuilds reuse the key, so it never replays. */
	revealLines(el, keyPrefix) {
		[...el.children].forEach((kid, i) => {
			this.revealLine(kid, `${keyPrefix}:${i}`);
			for (const md of kid.querySelectorAll(".markdown-content"))
				[...md.children].forEach((line, j) => this.revealLine(line, `${keyPrefix}:${i}:${j}`));
		});
	}

	revealLine(el, key) {
		if (this.fadedLines.has(key)) return;
		this.fadedLines.add(key);
		el.classList.add("fade-in");
	}

	scrollBottom(force) {
		if (force) this.stick = true;
		this.jumpBtn.classList.toggle("hidden", this.stick);
		// One write per frame: several renders/observers per tick otherwise fight over scrollTop.
		if (this.scrollRaf) return;
		this.scrollRaf = requestAnimationFrame(() => {
			this.scrollRaf = 0;
			if (this.stick) this.transcript.scrollTop = this.transcript.scrollHeight;
		});
	}

	// ── tok/s ──
	/** Live tok/s estimate from streamed deltas, until the billed reading replaces it. */
	liveTps() {
		if (!this.tps.startMs) return null;
		const secs = (performance.now() - this.tps.startMs) / 1000;
		if (secs < 0.8 || this.tps.chars < 24) return null;
		return this.tps.chars / 4 / secs;
	}

	/** Feed the live estimate from a streamed assistant delta. */
	trackTps(message) {
		const chars = textOf(message.content).length;
		if (!this.tps.startMs) this.tps = { startMs: performance.now(), chars };
		else this.tps.chars = chars;
		this.drawChrome();
	}

	/** Freeze the estimate as the last reading; the billed rate then takes over via get_state. */
	endTps() {
		this.lastEstTps = this.liveTps();
		this.tps = { startMs: 0, chars: 0 };
		this.drawChrome();
	}

	// ── header / status chips ──
	drawChrome() {
		const s = this.state;
		const busy = this.running || s?.isStreaming;
		this.titleEl.textContent = s?.sessionName || this.worker?.title || basename(this.worker?.cwd) || "session";
		let status = "idle";
		let dot = "";
		if (this.exited) [status, dot] = ["agent exited", "err"];
		else if (this.connState !== "open")
			[status, dot] = [this.connState === "connecting" ? "connecting…" : "reconnecting…", "warn"];
		else if (this.compacting || s?.isCompacting) [status, dot] = ["compacting", "live"];
		else if (this.retrying) [status, dot] = ["retrying", "warn"];
		else if (busy) [status, dot] = ["working", "live"];
		this.dotEl.className = `dot ${dot}`;
		this.subEl.textContent = `${status} · ${shortPath(this.worker?.cwd, info.home)}`;

		const chips = [];
		if (s?.caibi)
			chips.push(
				h("span", { class: `chip caibi${s.caibi === "bitchslapping" ? " on" : ""}`, text: "CAIBI" }),
			);
		if (s?.model)
			chips.push(
				h("button", { class: "chip accent", onclick: () => this.openModels() }, s.model.name || s.model.id),
			);
		if (s)
			chips.push(
				h(
					"button",
					{ class: "chip", onclick: () => this.openThinking() },
					h("span", { class: "lab", text: "think:" }),
					s.thinkingLevel ?? "off",
				),
			);
		if (s?.contextUsage)
			chips.push(
				h(
					"span",
					{ class: "chip" },
					h("span", { class: "lab", text: "ctx" }),
					`${Math.round(s.contextUsage.percent)}% · ${fmtTokens(s.contextUsage.tokens)}/${fmtTokens(s.contextUsage.contextWindow)}`,
				),
			);
		const tps = this.liveTps() ?? this.lastTps ?? this.lastEstTps;
		if (tps)
			chips.push(
				h("span", { class: "chip" }, `${tps.toFixed(1)}`, h("span", { class: "lab", text: "tok/s" })),
			);
		if (s?.fastModeActive) chips.push(h("span", { class: "chip" }, "fast"));
		if (s?.slowModeEnabled) chips.push(h("span", { class: "chip" }, "slow"));
		if (s?.usageLimit) chips.push(h("span", { class: "chip" }, `limit: ${s.usageLimit.stage}`));
		const running = [...this.subagents.values()].filter(a => a.status === "running" || a.status === "pending").length;
		if (this.subagents.size)
			chips.push(
				h(
					"button",
					{ class: `chip${running ? " accent" : ""}`, onclick: () => this.openSubagents() },
					`agents ${running}/${this.subagents.size}`,
				),
			);
		const phases = s?.todoPhases || [];
		const tasks = phases.flatMap(p => p.tasks);
		if (tasks.length)
			chips.push(
				h(
					"button",
					{ class: "chip", onclick: () => this.openTodos() },
					`todo ${tasks.filter(t => t.status === "completed").length}/${tasks.length}`,
				),
			);
		if (s?.goal?.goal)
			chips.push(
				h("button", { class: "chip accent", onclick: () => this.openGoal() }, `goal: ${s.goal.goal.status}`),
			);
		for (const [key, text] of this.statuses) chips.push(h("span", { class: "chip", title: key }, text));
		this.statusEl.replaceChildren(...chips);
		this.ctxEl.firstChild.style.width = `${Math.min(100, s?.contextUsage?.percent ?? 0)}%`;

		// composer chrome
		const showStop = busy && !this.exited;
		this.stopBtn.classList.toggle("hidden", !showStop);
		this.modeEl.classList.toggle("hidden", !showStop);
		if (!showStop && this.steerArmed) this.setSteerArmed(false);
		this.input.disabled = this.exited;
		this.sendBtn.disabled = this.exited;
		if (showStop) {
			this.modeEl.replaceChildren(
				...[
					["steer", "Steer"],
					["followUp", "Follow-up"],
					["interrupt", "Interrupt"],
				].map(([id, label]) =>
					h("button", {
						class: (this.steerArmed ? id === "steer" : this.mode === id) ? "on" : "",
						text: label,
						onclick: () => {
							this.setSteerArmed(false);
							this.mode = id;
							localStorage.setItem("rabid-send-mode", id);
							this.drawChrome();
						},
					}),
				),
			);
		}

		// queue strip
		const q = this.queue;
		const queued = [
			...q.steering.map((text, i) => ({ text, queue: "steering", live: i < (q.liveSteered || 0) })),
			...q.followUp.map(text => ({ text, queue: "followUp", live: false })),
		];
		this.queueEl.classList.toggle("hidden", !queued.length);
		this.queueEl.replaceChildren(
			...queued.map(item =>
				h(
					"span",
					{ class: "chip", title: item.queue },
					h(
						"span",
						{ class: "trunc", style: { maxWidth: "46vw" } },
						`${item.queue === "steering" ? "↪" : "⏭"} ${item.text}`,
					),
					item.live
						? null
						: h("button", {
								"aria-label": "Remove queued message",
								text: "✕",
								onclick: () => this.removeQueued(item),
							}),
				),
			),
		);

		// widgets
		this.widgetEl.classList.toggle("hidden", this.widgets.size === 0);
		this.widgetEl.replaceChildren(
			...[...this.widgets].map(([key, lines]) => h("pre", { title: key, text: lines.join("\n") })),
		);

		// banner
		this.bannerEl.classList.toggle("hidden", !this.exited);
		if (this.exited) {
			this.bannerEl.replaceChildren(
				h("span", { class: "err-text grow", text: this.exitInfo || "The agent process exited." }),
				h("button", { class: "btn small primary", text: "Resume session", onclick: () => this.restart() }),
				h("button", { class: "btn small", text: "Home", onclick: () => go("/") }),
			);
		}
	}

	async restart() {
		const file = this.state?.sessionFile || this.worker?.sessionFile;
		try {
			const { worker } = await api("/api/workers", {
				method: "POST",
				body: { cwd: this.worker?.cwd, resume: file, continue: !file || undefined },
			});
			go(`/w/${worker.id}`);
		} catch (error) {
			toast(error.message, "err", 8000);
		}
	}

	// ── inbound frames ──
	onFrame(f) {
		if (this.disposed) return;
		switch (f.type) {
			case "web_hello":
				this.worker = f.worker;
				this.exited = f.worker.status === "exited";
				if (this.exited) this.exitInfo = f.worker.error || `agent exited (code ${f.worker.exitCode})`;
				for (const req of f.pendingUi || []) this.onFrame(req);
				for (const old of f.recent || []) this.onFrame(old);
				this.drawChrome();
				if (!this.exited) this.resync();
				return;
			case "web_exit":
				this.exited = true;
				this.exitInfo = f.error || `agent exited (code ${f.code})`;
				this.running = false;
				this.drawChrome();
				return;
			case "web_error":
				toast(f.error, "err", 7000);
				return;
			case "agent_start":
				this.running = true;
				this.drawChrome();
				return;
			case "agent_end":
				this.running = false;
				this.retrying = null;
				this.tps = { startMs: 0, chars: 0 };
				this.live.tools.clear();
				this.queueSync();
				this.queueStateRefresh();
				return;
			case "message_start":
				if (f.message.role === "toolResult") return;
				this.live.msgs.push({ message: f.message, done: false });
				this.scheduleLive();
				return;
			case "message_update": {
				const item = [...this.live.msgs].reverse().find(m => !m.done && m.message.role === f.message.role);
				if (item) item.message = f.message;
				else if (f.message.role === "assistant") this.live.msgs.push({ message: f.message, done: false });
				if (f.message.role === "assistant") this.trackTps(f.message);
				// State chips (ctx, todo, agents) must track the stream like tok/s does.
				this.queueStateRefresh();
				this.scheduleLive();
				return;
			}
			case "message_end": {
				const item = [...this.live.msgs].reverse().find(m => !m.done && m.message.role === f.message.role);
				if (item) {
					item.message = f.message;
					item.done = true;
				}
				if (f.message.role === "assistant") this.endTps();
				this.queueSync();
				return;
			}
			case "tool_execution_start":
				this.live.tools.set(f.toolCallId, { name: f.toolName, args: f.args, running: true, result: undefined });
				this.scheduleLive();
				return;
			case "tool_execution_update": {
				const t = this.live.tools.get(f.toolCallId) || { name: f.toolName, args: f.args, running: true };
				t.result = f.partialResult;
				this.live.tools.set(f.toolCallId, t);
				this.scheduleLive();
				return;
			}
			case "tool_execution_end": {
				const t = this.live.tools.get(f.toolCallId) || { name: f.toolName, args: {} };
				t.running = false;
				t.result = { ...(f.result || {}), isError: f.isError };
				this.live.tools.set(f.toolCallId, t);
				this.scheduleLive();
				this.queueSync();
				if (f.toolName === "todo") this.queueStateRefresh();
				return;
			}
			case "queue_update":
				this.queue = { steering: f.steering || [], followUp: f.followUp || [], liveSteered: f.liveSteered || 0 };
				this.drawChrome();
				return;
			case "auto_compaction_start":
				this.compacting = true;
				this.drawChrome();
				return;
			case "auto_compaction_end":
				this.compacting = false;
				this.queueStateRefresh();
				this.resyncEntries();
				return;
			case "auto_retry_start":
				this.retrying = f;
				toast(
					`Retrying after error${f.attempt ? ` (attempt ${f.attempt}${f.maxAttempts ? `/${f.maxAttempts}` : ""})` : ""}…`,
					"warn",
					3000,
				);
				this.drawChrome();
				return;
			case "auto_retry_end":
				this.retrying = null;
				this.drawChrome();
				return;
			case "model_changed":
			case "thinking_level_changed":
			case "goal_updated":
			case "config_update":
			case "session_info_update":
			case "todo_auto_clear":
				this.queueStateRefresh();
				return;
			case "notice":
				toast(f.message, f.level === "error" ? "err" : f.level === "warning" ? "warn" : "", 6000);
				return;
			case "irc_message":
				toast(`${f.from ?? "agent"}: ${f.text ?? f.message ?? ""}`, "", 6000);
				return;
			case "todo_reminder":
				return;
			case "command_output":
				this.sys.push({ text: f.text });
				this.renderSys();
				return;
			case "prompt_result":
				if (f.status === "error" && f.error) toast(f.error.message, "err", 9000);
				this.queueStateRefresh();
				return;
			case "available_commands_update":
				this.commands = f.commands || [];
				return;
			case "extension_ui_request":
				this.onUiRequest(f);
				return;
			case "subagent_lifecycle":
				this.onSubagent(f.payload, null);
				return;
			case "subagent_progress":
				this.onSubagent(f.payload, f.payload.progress);
				return;
			case "btw_delta":
				this.btwSheet?.delta(f);
				return;
			case "btw_record":
				this.btwSheet?.record(f.record);
				return;
			default:
		}
	}

	onSubagent(p, progress) {
		const id = p.id || progress?.id;
		if (!id) return;
		const prev = this.subagents.get(id) || {};
		this.subagents.set(id, {
			...prev,
			...p,
			progress: progress || prev.progress,
			status: progress?.status || p.status || prev.status,
		});
		this.drawChromeSoon();
		this.subagentSheet?.draw();
	}

	drawChromeSoon() {
		clearTimeout(this.chromeTimer);
		this.chromeTimer = setTimeout(() => this.drawChrome(), 250);
	}

	// ── state sync ──
	async resync() {
		const c = this.conn;
		try {
			await Promise.all([
				c.request({ type: "set_ask_dialog", enabled: true }).catch(() => {}),
				c.request({ type: "set_subagent_subscription", level: "progress" }).catch(() => {}),
				this.refreshState(),
				this.fullSync(),
				c
					.request({ type: "get_available_commands" })
					.then(d => (this.commands = d.commands || []))
					.catch(() => {}),
				c
					.request({ type: "get_subagents" })
					.then(d => {
						for (const a of d.subagents || []) this.subagents.set(a.id, { ...a, id: a.id });
					})
					.catch(() => {}),
			]);
			this.drawChrome();
		} catch (error) {
			toast(`Sync failed: ${error.message}`, "err");
		}
	}

	queueStateRefresh() {
		clearTimeout(this.stateTimer);
		this.stateTimer = setTimeout(() => this.refreshState(), 200);
	}

	async refreshState() {
		try {
			const s = await this.conn.request({ type: "get_state" });
			this.state = s;
			this.running = s.isStreaming;
			this.compacting = s.isCompacting;
			if (typeof s.tokensPerSecond === "number") this.lastTps = s.tokensPerSecond;
			if (s.queuedMessages) this.queue = s.queuedMessages;
			this.drawChrome();
		} catch {
			// transient; the next event refreshes again
		}
	}

	queueSync() {
		clearTimeout(this.syncTimer);
		this.syncTimer = setTimeout(() => this.syncEntries(), 60);
	}

	async fullSync() {
		this.entries = [];
		this.entryIndex.clear();
		this.results.clear();
		await this.syncEntries(true);
	}

	resyncEntries() {
		return this.fullSync();
	}

	async syncEntries(full) {
		if (this.syncing) {
			this.syncAgain = true;
			return;
		}
		this.syncing = true;
		try {
			const since = !full && this.entries.length ? this.entries[this.entries.length - 1].id : undefined;
			let data;
			try {
				data = await this.conn.request({ type: "get_entries", since }, 120000);
			} catch (error) {
				if (error.code !== "unknown_since") throw error;
				this.entries = [];
				this.entryIndex.clear();
				this.results.clear();
				data = await this.conn.request({ type: "get_entries" }, 120000);
			}
			for (const e of data.entries) {
				if (this.entryIndex.has(e.id)) continue;
				this.entries.push(e);
				this.entryIndex.set(e.id, e);
				if (e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId)
					this.results.set(e.message.toolCallId, e.message);
			}
			this.leafId = data.leafId;
			this.live.msgs = this.live.msgs.filter(m => !m.done);
			for (const id of this.results.keys()) this.live.tools.delete(id);
			this.recomputePath();
			this.renderEntries();
			this.renderLive();
			this.refreshToolCards();
		} catch (error) {
			if (error.message !== "disconnected") toast(`Transcript sync failed: ${error.message}`, "err");
		} finally {
			this.syncing = false;
			if (this.syncAgain) {
				this.syncAgain = false;
				this.syncEntries();
			}
		}
	}

	recomputePath() {
		const path = [];
		let cur = this.leafId ? this.entryIndex.get(this.leafId) : this.entries[this.entries.length - 1];
		const seen = new Set();
		while (cur && !seen.has(cur.id)) {
			seen.add(cur.id);
			path.push(cur);
			cur = cur.parentId ? this.entryIndex.get(cur.parentId) : undefined;
		}
		this.path = path.reverse();
	}

	// ── rendering ──
	renderEntries() {
		const ids = this.path.map(e => e.id);
		const prev = this.renderedIds;
		const startIdx = this.shownFrom;
		const visible = ids.slice(startIdx);
		const isAppend = prev.length <= visible.length && prev.every((id, i) => id === visible[i]) && prev.length > 0;
		if (!isAppend) {
			if (!prev.length || ids.length - this.shownFrom > 200 || this.shownFrom > ids.length)
				this.shownFrom = Math.max(0, ids.length - 60);
			this.entriesEl.replaceChildren();
			this.toolCards.clear();
			this.renderedIds = [];
		}
		const from = this.shownFrom + this.renderedIds.length;
		for (let i = from; i < this.path.length; i++) {
			const el = this.renderEntry(this.path[i]);
			if (el) this.entriesEl.append(el);
			this.renderedIds.push(this.path[i].id);
		}
		this.moreBtn.classList.toggle("hidden", this.shownFrom === 0);
		this.scrollBottom();
	}

	loadEarlier() {
		const t = this.transcript;
		const before = t.scrollHeight;
		this.shownFrom = Math.max(0, this.shownFrom - 60);
		this.renderedIds = [];
		this.renderEntries();
		t.scrollTop = t.scrollHeight - before;
		this.stick = false;
	}

	moreButton(entry) {
		return h("button", {
			class: "more",
			"aria-label": "Message actions",
			text: "⋯",
			onclick: () => this.entryMenu(entry),
		});
	}

	renderEntry(entry) {
		if (entry.type === "message") return this.renderMessage(entry, entry.message);
		if (entry.type === "model_change") return h("div", { class: "sysline", text: `model → ${entry.model}` });
		if (entry.type === "thinking_level_change")
			return h("div", { class: "sysline", text: `thinking → ${entry.thinkingLevel}` });
		if (entry.type === "compaction") {
			const body = h("div", { class: "markdown-content hidden", html: md(entry.summary || "") });
			return h(
				"div",
				{ class: "sysline box", onclick: () => body.classList.toggle("hidden") },
				`Compacted from ${(entry.tokensBefore || 0).toLocaleString()} tokens (tap to read summary)`,
				body,
			);
		}
		if (entry.type === "branch_summary")
			return h(
				"div",
				{ class: "sysline box" },
				h("b", { text: "Branch summary" }),
				h("div", { class: "markdown-content", html: md(entry.summary || "") }),
			);
		if (entry.type === "custom_message" && entry.display)
			return h(
				"div",
				{ class: "sysline box" },
				h("b", { text: `[${entry.customType}] ` }),
				h("div", {
					class: "markdown-content",
					html: md(typeof entry.content === "string" ? entry.content : textOf(entry.content)),
				}),
			);
		return null;
	}

	renderMessage(entry, msg) {
		if (msg.role === "user" || msg.role === "developer") {
			const text = textOf(msg.content);
			const root = h(
				"div",
				{ class: `msg user-message${msg.role === "developer" ? " developer-message" : ""}` },
				entry ? this.moreButton(entry) : null,
				messageImages(msg.content),
				text.trim() ? h("div", { class: "markdown-content", html: mdUserText(text) }) : null,
			);
			this.revealLines(root, entry?.id ?? msg.id ?? msg.role);
			return root;
		}
		if (msg.role === "assistant") return this.renderAssistant(entry, msg, false);
		if (msg.role === "bashExecution" || msg.role === "jsExecution") {
			const bad = msg.cancelled || (msg.exitCode !== 0 && msg.exitCode !== null && msg.exitCode !== undefined);
			return h(
				"div",
				{ class: "msg shell" },
				h("div", { class: "cmd", text: `$ ${msg.command ?? msg.code}` }),
				msg.output ? collapsedOutput(msg.output) : null,
				bad
					? h("div", {
							class: "err-text",
							style: { padding: "0 10px 6px" },
							text: msg.cancelled ? "(cancelled)" : `(exit ${msg.exitCode})`,
						})
					: null,
			);
		}
		return null;
	}

	/** Build an assistant bubble. Live bubbles are rebuilt per frame, so tool cards are reused via `this.toolCards`. */
	renderAssistant(entry, msg, live) {
		const root = h("div", { class: "msg assistant-message" }, entry ? this.moreButton(entry) : null);
		for (const block of msg.content || []) {
			if (block.type === "text") {
				if (block.text.trim())
					root.append(h("div", { class: "assistant-text markdown-content", html: md(block.text) }));
			} else if (block.type === "thinking") {
				if (!(block.thinking || "").trim()) continue;
				root.append(
					h(
						"details",
						{ class: "thinking", open: !this.hideThinking },
						h("summary", { text: live ? "Thinking…" : "Thinking" }),
						h("div", { class: "body", text: block.thinking.trim() }),
					),
				);
			} else if (block.type === "image") {
				root.append(
					h(
						"div",
						{ class: "message-images" },
						h("img", { class: "message-image", src: `data:${block.mimeType};base64,${block.data}` }),
					),
				);
			} else if (block.type === "toolCall") {
				root.append(this.toolCard(block));
			}
		}
		if (msg.stopReason === "aborted") root.append(h("div", { class: "err-text", text: "Aborted" }));
		else if (msg.stopReason === "error")
			root.append(h("div", { class: "err-text", text: `Error: ${msg.errorMessage || "unknown error"}` }));
		this.revealLines(root, msg.id ?? "live");
		return root;
	}

	toolCard(call) {
		let card = this.toolCards.get(call.id);
		if (!card) {
			const el = document.createElement("rabid-tool-view");
			el.className = "tool-execution";
			// A card created while thinking is shown starts expanded.
			requestAnimationFrame(() => this.setToolCardExpanded(el, !this.hideThinking));
			card = { el, call };
			this.toolCards.set(call.id, card);
		}
		card.call = call;
		this.applyToolData(call.id, card);
		return card.el;
	}

	applyToolData(id, card) {
		const persisted = this.results.get(id);
		const live = this.live.tools.get(id);
		const result = persisted || live?.result;
		const sig = `${card.call.name}|${persisted ? 1 : 0}|${live?.running}|${JSON.stringify(result ?? null).length}|${this.running}|${this.subagents.size}`;
		if (card.sig === sig) return;
		card.sig = sig;
		const running = !persisted && (live ? live.running : this.running);
		card.el.data = {
			name: card.call.name,
			args: card.call.arguments || {},
			result,
			running,
			defaultOpen: false,
			host: {
				hasAgent: agentId => this.subagents.has(agentId),
				openAgent: agentId => this.openSubagentTranscript(agentId),
			},
		};
		// The dot turning green means a success result landed: show the body without a click.
		const green = !!result && !running && result.isError !== true;
		if (green && !card.green) this.setToolCardExpanded(card.el, true);
		card.green = green;
	}

	refreshToolCards() {
		for (const [id, card] of this.toolCards) this.applyToolData(id, card);
	}

	scheduleLive() {
		if (this.renderTimer) return;
		this.renderTimer = setTimeout(() => {
			this.renderTimer = null;
			this.renderLive();
		}, TOOL_LIVE_THROTTLE_MS);
	}

	renderLive() {
		const els = [];
		for (const item of this.live.msgs) {
			const el =
				this.renderMessage(null, item.message) ||
				(item.message.role === "assistant" ? this.renderAssistant(null, item.message, !item.done) : null);
			if (el) els.push(el);
		}
		this.typingEl.text = this.running && !els.length ? "working…" : "";
		this.liveEl.replaceChildren(...els);
		this.refreshToolCards();
		this.scrollBottom();
	}

	renderSys() {
		this.sysEl.replaceChildren(
			...this.sys
				.slice(-8)
				.map(s =>
					h(
						"div",
						{ class: "sysline box command-output" },
						h("div", { class: "markdown-content", html: md(stripAnsi(s.text)) }),
					),
				),
		);
		this.scrollBottom();
	}

	// ── composer ──
	onKey(e) {
		if (this.slashItems?.length && (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && this.slashSel >= 0))) {
			e.preventDefault();
			this.acceptSlash(this.slashItems[Math.max(0, this.slashSel)]);
			return;
		}
		if (e.key === "ArrowDown" && this.slashItems?.length) {
			e.preventDefault();
			this.slashSel = Math.min(this.slashItems.length - 1, this.slashSel + 1);
			this.drawSlash();
			return;
		}
		if (e.key === "ArrowUp" && this.slashItems?.length) {
			e.preventDefault();
			this.slashSel = Math.max(0, this.slashSel - 1);
			this.drawSlash();
			return;
		}
		if (e.key === "Escape") {
			if (!this.slashEl.classList.contains("hidden")) {
				this.slashEl.classList.add("hidden");
				return;
			}
			// Escape arms a steer for what is being typed; Enter then sends it mid-stream.
			// Nothing is sent and the turn is not interrupted; a second Escape disarms.
			if (this.running) {
				e.preventDefault();
				this.setSteerArmed(!this.steerArmed);
				this.drawChrome();
			}
		}
		if (e.key === "Enter" && !e.shiftKey && !isTouch && !e.isComposing) {
			e.preventDefault();
			this.submit();
		}
	}

	onInput() {
		const ta = this.input;
		ta.style.height = "auto";
		ta.style.height = `${Math.min(ta.scrollHeight, innerHeight * 0.4)}px`;
		ta.classList.toggle("shellmode", ta.value.startsWith("!"));
		this.updateSlash();
	}

	updateSlash() {
		const text = this.input.value;
		if (!text.startsWith("/") || text.includes("\n")) {
			this.slashItems = null;
			this.slashEl.classList.add("hidden");
			return;
		}
		const space = text.indexOf(" ");
		let items;
		if (space === -1) {
			const q = text.slice(1).toLowerCase();
			items = this.commands
				.filter(c => c.name.toLowerCase().includes(q) || (c.aliases || []).some(a => a.toLowerCase().includes(q)))
				.sort(
					(a, b) =>
						Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)) ||
						a.name.localeCompare(b.name),
				)
				.slice(0, 40)
				.map(c => ({ insert: `/${c.name} `, label: `/${c.name}`, desc: c.description || c.input?.hint || "" }));
		} else {
			const cmd = this.commands.find(
				c => c.name === text.slice(1, space) || (c.aliases || []).includes(text.slice(1, space)),
			);
			const rest = text.slice(space + 1).toLowerCase();
			items =
				!cmd || rest.includes(" ")
					? []
					: (cmd.subcommands || [])
							.filter(s => s.name.toLowerCase().startsWith(rest))
							.map(s => ({
								insert: `${text.slice(0, space + 1)}${s.name} `,
								label: s.name,
								desc: s.description || s.usage || "",
							}));
		}
		this.slashItems = items;
		this.slashSel = -1;
		this.drawSlash();
	}

	drawSlash() {
		const items = this.slashItems || [];
		this.slashEl.classList.toggle("hidden", !items.length);
		this.slashEl.replaceChildren(
			...items.map((it, i) =>
				h(
					"button",
					{
						class: i === this.slashSel ? "sel" : "",
						onmousedown: e => e.preventDefault(),
						onclick: () => this.acceptSlash(it),
					},
					h("span", { class: "n", text: it.label }),
					h("span", { class: "d", text: it.desc }),
				),
			),
		);
	}

	acceptSlash(item) {
		this.input.value = item.insert;
		this.input.focus();
		this.onInput();
	}

	async pickImages() {
		for (const file of this.fileInput.files) {
			try {
				this.attachments.push(await toImageContent(file));
			} catch (error) {
				toast(`${file.name}: ${error.message}`, "err");
			}
		}
		this.fileInput.value = "";
		this.drawAttachments();
	}

	/** Clipboard paste: text flows into the textarea natively; images become attachments. */
	async onPaste(event) {
		const files = [...(event.clipboardData?.files || [])].filter(f => f.type.startsWith("image/"));
		if (!files.length) return;
		event.preventDefault();
		for (const file of files) {
			try {
				this.attachments.push(await toImageContent(file));
			} catch (error) {
				toast(`${file.name}: ${error.message}`, "err");
			}
		}
		this.drawAttachments();
	}

	drawAttachments() {
		this.attachEl.classList.toggle("hidden", !this.attachments.length);
		this.attachEl.replaceChildren(
			...this.attachments.map((a, i) =>
				h(
					"div",
					{ class: "thumb" },
					h("img", { src: a.preview }),
					h("button", {
						class: "x",
						"aria-label": "Remove image",
						text: "✕",
						onclick: () => (this.attachments.splice(i, 1), this.drawAttachments()),
					}),
				),
			),
		);
	}

	async submit() {
		const text = this.input.value.trim();
		const images = this.attachments.map(({ type, data, mimeType }) => ({ type, data, mimeType }));
		if (!text && !images.length) return;
		const c = this.conn;
		try {
			if (text.startsWith("!") && !images.length) {
				this.clearInput();
				const command = text.replace(/^!!?/, "").trim();
				if (!command) return;
				const res = await c.request({ type: "bash", command }, 0);
				if (res?.cancelled) toast("Command cancelled", "warn", 2000);
				this.queueSync();
				return;
			}
			const busy = this.running || this.state?.isStreaming;
			const mode = busy && this.steerArmed ? "steer" : this.mode;
			if (this.steerArmed) {
				this.setSteerArmed(false);
				this.drawChrome();
			}
			let cmd;
			if (busy && mode === "interrupt")
				cmd = { type: "abort_and_prompt", message: text, images: images.length ? images : undefined };
			else
				cmd = {
					type: "prompt",
					message: text,
					images: images.length ? images : undefined,
					streamingBehavior: busy ? (mode === "followUp" ? "followUp" : "steer") : undefined,
				};
			this.clearInput();
			this.stick = true;
			await c.request(cmd);
		} catch (error) {
			this.input.value = text;
			toast(error.message, "err", 7000);
		}
	}

	setSteerArmed(armed) {
		this.steerArmed = armed;
		this.input.classList.toggle("steerarmed", armed);
		this.input.setAttribute("aria-description", armed ? "Steer armed: Enter sends into the running turn" : "");
	}

	clearInput() {
		this.input.value = "";
		this.attachments = [];
		this.drawAttachments();
		this.onInput();
	}

	async abort() {
		try {
			await this.conn.request({ type: "abort" });
			this.conn.request({ type: "abort_bash" }).catch(() => {});
		} catch (error) {
			toast(error.message, "err");
		}
	}

	async removeQueued(item) {
		try {
			const res = await this.conn.request({ type: "remove_queued_message", message: item.text, queue: item.queue });
			if (res.removed && !this.input.value) this.input.value = item.text;
			this.onInput();
		} catch (error) {
			toast(error.message, "err");
		}
	}

	// ── extension UI dialogs ──
	respond(id, payload) {
		try {
			this.conn.send({ type: "extension_ui_response", id, ...payload });
		} catch (error) {
			toast(error.message, "err");
		}
	}

	onUiRequest(req) {
		switch (req.method) {
			case "notify":
				toast(req.message, req.notifyType === "error" ? "err" : req.notifyType === "warning" ? "warn" : "", 6000);
				return;
			case "setStatus":
				if (req.statusText) this.statuses.set(req.statusKey, req.statusText);
				else this.statuses.delete(req.statusKey);
				this.drawChrome();
				return;
			case "setWidget":
				if (req.widgetLines?.length) this.widgets.set(req.widgetKey, req.widgetLines);
				else this.widgets.delete(req.widgetKey);
				this.drawChrome();
				return;
			case "set_editor_text":
				this.input.value = req.text;
				this.onInput();
				return;
			case "setTitle":
				return;
			case "open_url":
				this.showOpenUrl(req);
				return;
			case "cancel":
				this.dialogs.get(req.targetId)?.close();
				this.dialogs.delete(req.targetId);
				return;
			case "select":
			case "confirm":
			case "input":
			case "editor":
			case "ask":
				if (!this.dialogs.has(req.id)) this.showDialog(req);
				return;
			default:
		}
	}

	showOpenUrl(req) {
		const url = req.launchUrl || req.url;
		openSheet({
			title: "Open to continue",
			body: [
				req.instructions ? h("div", { text: req.instructions, style: { whiteSpace: "pre-wrap" } }) : null,
				h("a", {
					class: "btn primary",
					href: req.url,
					target: "_blank",
					rel: "noopener noreferrer",
					text: "Open sign-in page",
				}),
				h("pre", { class: "out", text: url }),
				h("button", { class: "btn", text: "Copy link", onclick: () => copyText(url) }),
			],
		});
	}

	showDialog(req) {
		let answered = false;
		const answer = payload => {
			answered = true;
			this.respond(req.id, payload);
			this.dialogs.delete(req.id);
			sheet.close();
		};
		let body;
		let footer;
		let title = req.title || "Input needed";
		if (req.method === "select") {
			body = h(
				"div",
				{ class: "list" },
				req.options.map((opt, i) =>
					h(
						"button",
						{ class: "item", onclick: () => answer({ value: opt }) },
						h(
							"div",
							{ class: "grow" },
							h("div", { class: "title", text: opt }),
							req.optionDetails?.[i]?.description
								? h("div", { class: "meta", text: req.optionDetails[i].description })
								: null,
						),
					),
				),
			);
		} else if (req.method === "confirm") {
			body = h("div", { text: req.message, style: { whiteSpace: "pre-wrap" } });
			footer = [
				h("button", { class: "btn", text: "No", onclick: () => answer({ confirmed: false }) }),
				h("button", { class: "btn primary", text: "Yes", onclick: () => answer({ confirmed: true }) }),
			];
		} else if (req.method === "input" || req.method === "editor") {
			const multiline = req.method === "editor";
			const field = multiline
				? h("textarea", {
						class: "input",
						value: req.prefill || "",
						rows: req.promptStyle ? 4 : 10,
						placeholder: req.promptStyle ? "Your answer" : "",
					})
				: h("input", { class: "input", placeholder: req.placeholder || "" });
			body = field;
			if (!multiline) field.addEventListener("keydown", e => e.key === "Enter" && answer({ value: field.value }));
			footer = [
				h("button", { class: "btn", text: "Cancel", onclick: () => answer({ cancelled: true }) }),
				h("button", { class: "btn primary", text: "Submit", onclick: () => answer({ value: field.value }) }),
			];
			setTimeout(() => field.focus(), 60);
		} else if (req.method === "ask") {
			title = "Question";
			const forms = req.questions.map(q => {
				const multi = q.multi === true;
				const inputs = q.options.map((opt, i) =>
					h("input", {
						type: multi ? "checkbox" : "radio",
						name: `${req.id}-${q.id}`,
						value: opt.label,
						checked: q.recommended === i && !multi,
					}),
				);
				const other = h("input", { class: "input", placeholder: "Other (type your own)" });
				const node = h(
					"fieldset",
					{ class: "card col", style: { margin: 0 } },
					h("legend", { text: q.header || "" }),
					h("div", { style: { fontWeight: 600 }, text: q.question }),
					...q.options.map((opt, i) =>
						h(
							"label",
							{ class: "switch" },
							h(
								"span",
								{},
								h("div", { text: opt.label }),
								opt.description ? h("div", { class: "meta muted", text: opt.description }) : null,
							),
							inputs[i],
						),
					),
					other,
				);
				return { q, inputs, other, node, multi };
			});
			body = forms.map(f => f.node);
			footer = [
				h("button", { class: "btn", text: "Skip", onclick: () => answer({ cancelled: true }) }),
				h("button", {
					class: "btn primary",
					text: "Submit",
					onclick: () => {
						answer({
							answers: forms.map(f => {
								const selected = f.inputs.filter(i => i.checked).map(i => i.value);
								const custom = f.other.value.trim();
								return {
									id: f.q.id,
									selectedOptions: !f.multi && custom ? [] : selected,
									customInput: custom || undefined,
								};
							}),
						});
					},
				}),
			];
		}
		const sheet = openSheet({
			title,
			body,
			footer,
			onClose: () => {
				if (!answered) {
					this.dialogs.delete(req.id);
					this.respond(req.id, { cancelled: true });
				}
			},
		});
		this.dialogs.set(req.id, sheet);
	}

	// ── menus ──
	openMenu() {
		const item = (label, hint, fn) =>
			h(
				"button",
				{ class: "item", onclick: () => (sheet.close(), fn()) },
				h(
					"div",
					{ class: "grow" },
					h("div", { class: "title", text: label }),
					hint ? h("div", { class: "meta", text: hint }) : null,
				),
			);
		const sheet = openSheet({
			title: "Menu",
			body: h(
				"div",
				{ class: "list" },
				item("Model", this.state?.model?.name, () => this.openModels()),
				item("Thinking level", this.state?.thinkingLevel, () => this.openThinking()),
				item("Session", "rename · fork · tree · compact · export", () => this.openSessionMenu()),
				item("Switch session", "resume another conversation here", () => this.openSwitchSession()),
				this.host && this.host.paneCount < MAX_SPLIT_PANES
					? item("Split right", "open a second pane beside this one", () => this.host.split(this.node, "h"))
					: null,
				this.host && this.host.paneCount < MAX_SPLIT_PANES
					? item("Split down", "open a second pane below this one", () => this.host.split(this.node, "v"))
					: null,
				this.host && this.host.paneCount > 1
					? item("Close this pane", "collapse back into the sibling pane", () => this.host.closePane(this.node))
					: null,
				item("Open another directory…", "a session in a folder, in this pane", () => this.openInDirectory()),
				item("Slash commands", `${this.commands.length} available`, () => this.openCommands()),
				item("Settings", "fast, slow, compaction, retry, queues", () => this.openSettings()),
				item("Sub-agents", `${this.subagents.size} this session`, () => this.openSubagents()),
				item("Todos", "", () => this.openTodos()),
				item("Goal mode", this.state?.goal?.goal?.objective, () => this.openGoal()),
				item("Side question (/btw)", "ask without touching the conversation", () => this.openBtw()),
				item("Accounts", "log in / out of providers", () => this.openAccounts()),
				item("Files", this.worker?.cwd, () =>
					go(
						`/f?p=${encodeURIComponent(this.worker?.cwd || info.home)}&from=${encodeURIComponent(`/w/${this.workerId}`)}`,
					),
				),
				item("System prompt & tools", "", () => this.openPrompt()),
				item("Theme", localStorage.getItem("rabid-theme") || "auto", cycleTheme),
				item("Stop agent process", "session stays on disk", async () => {
					if (
						!(await confirmSheet(
							"Stop agent?",
							"The agent process will be killed. You can resume the session later.",
							{ yes: "Stop", danger: true },
						))
					)
						return;
					await api(`/api/workers/${this.workerId}`, { method: "DELETE" }).catch(e => toast(e.message, "err"));
					go("/");
				}),
			),
		});
	}

	async run(cmd, { ok, timeout } = {}) {
		try {
			const data = await this.conn.request(cmd, timeout);
			if (ok) toast(ok, "", 1800);
			return data;
		} catch (error) {
			toast(error.message, "err", 7000);
			return undefined;
		}
	}

	async afterSessionChange() {
		this.live = { msgs: [], tools: new Map() };
		this.sys = [];
		this.renderSys();
		this.renderedIds = [];
		this.shownFrom = 0;
		this.subagents.clear();
		await this.resync();
	}

	openModels() {
		const search = h("input", { class: "input", type: "search", placeholder: "Filter models…" });
		const list = h("div", { class: "list" }, h("div", { class: "empty", text: "Loading models…" }));
		const sheet = openSheet({
			title: "Model",
			full: true,
			body: [search, list],
			footer: h("button", {
				class: "btn",
				text: "Cycle to next",
				onclick: async () => {
					const r = await this.run({ type: "cycle_model" });
					if (r) {
						this.refreshState();
						sheet.close();
					}
				},
			}),
		});
		let models = [];
		const draw = () => {
			const q = search.value.toLowerCase();
			const cur = this.state?.model;
			list.replaceChildren(
				...models
					.filter(m => `${m.provider} ${m.id} ${m.name}`.toLowerCase().includes(q))
					.map(m =>
						h(
							"button",
							{
								class: "item",
								onclick: async () => {
									if (
										await this.run(
											{ type: "set_model", provider: m.provider, modelId: m.id },
											{ ok: `Model: ${m.name || m.id}` },
										)
									) {
										this.refreshState();
										sheet.close();
									}
								},
							},
							h(
								"div",
								{ class: "grow" },
								h("div", { class: "title trunc", text: m.name || m.id }),
								h("div", {
									class: "meta trunc",
									text: `${m.provider} · ${fmtTokens(m.contextWindow)} ctx${m.reasoning ? " · reasoning" : ""}`,
								}),
							),
							cur && cur.id === m.id && cur.provider === m.provider
								? h("span", { class: "badge ok", text: "current" })
								: null,
						),
					),
			);
		};
		search.addEventListener("input", draw);
		this.conn
			.request({ type: "get_available_models" }, 120000)
			.then(d => {
				models = d.models || [];
				draw();
			})
			.catch(e => list.replaceChildren(h("div", { class: "empty", text: e.message })));
	}

	async openThinking() {
		const data = await this.run({ type: "get_available_thinking_levels" });
		if (!data) return;
		const sheet = openSheet({
			title: "Thinking level",
			body: h(
				"div",
				{ class: "list" },
				data.levels.map(level =>
					h(
						"button",
						{
							class: "item",
							onclick: async () => {
								if (await this.run({ type: "set_thinking_level", level })) {
									this.refreshState();
									sheet.close();
								}
							},
						},
						h("div", { class: "grow", text: level }),
						this.state?.thinkingLevel === level ? h("span", { class: "badge ok", text: "current" }) : null,
					),
				),
			),
		});
	}

	openCommands() {
		const search = h("input", { class: "input", type: "search", placeholder: "Filter commands…" });
		const list = h("div", { class: "list" });
		const draw = () => {
			const q = search.value.toLowerCase();
			list.replaceChildren(
				...this.commands
					.filter(c => `${c.name} ${c.description || ""} ${c.source}`.toLowerCase().includes(q))
					.map(c =>
						h(
							"button",
							{
								class: "item",
								onclick: () => {
									sheet.close();
									this.input.value = `/${c.name} `;
									this.input.focus();
									this.onInput();
								},
							},
							h(
								"div",
								{ class: "grow" },
								h("div", { class: "title trunc mono", text: `/${c.name}` }),
								h("div", { class: "meta", text: c.description || c.input?.hint || "" }),
							),
							h("span", { class: "badge", text: c.source }),
						),
					),
			);
		};
		search.addEventListener("input", draw);
		const sheet = openSheet({ title: "Slash commands", full: true, body: [search, list] });
		draw();
	}

	openSettings() {
		const s = this.state || {};
		const toggle = (label, checked, onChange, hint) =>
			h(
				"label",
				{ class: "switch" },
				h("span", {}, h("div", { text: label }), hint ? h("div", { class: "meta muted", text: hint }) : null),
				h("input", {
					type: "checkbox",
					checked,
					onchange: async e => {
						const ok = await this.run(onChange(e.target.checked));
						if (ok === undefined) e.target.checked = !e.target.checked;
						this.refreshState();
					},
				}),
			);
		const select = (label, value, options, make) =>
			h(
				"label",
				{ class: "field" },
				label,
				h(
					"select",
					{
						class: "select",
						onchange: async e => {
							const cmd = make(e.target.value);
							if (cmd && (await this.run(cmd, { ok: "Applied" })) !== undefined) this.refreshState();
						},
					},
					options.map(o => h("option", { value: o, text: o || "(leave unchanged)", selected: o === value })),
				),
			);
		openSheet({
			title: "Settings",
			full: true,
			body: [
				toggle("Fast mode", s.fastModeEnabled, enabled => ({ type: "set_fast_mode", enabled })),
				s.slowModeSupported
					? toggle(
							"Slow mode",
							s.slowModeEnabled,
							enabled => ({ type: "set_slow_mode", enabled }),
							s.slowModeScope === "global" ? "applies to every session" : "this session",
						)
					: null,
				toggle("Auto-compaction", s.autoCompactionEnabled, enabled => ({ type: "set_auto_compaction", enabled })),
				select("Auto-retry (current value is not reported by the agent)", "", ["", "on", "off"], v =>
					v ? { type: "set_auto_retry", enabled: v === "on" } : undefined,
				),
				select("Steering queue", s.steeringMode, ["all", "one-at-a-time"], mode => ({
					type: "set_steering_mode",
					mode,
				})),
				select("Follow-up queue", s.followUpMode, ["all", "one-at-a-time"], mode => ({
					type: "set_follow_up_mode",
					mode,
				})),
				select("Interrupt mode", s.interruptMode, ["immediate", "wait"], mode => ({
					type: "set_interrupt_mode",
					mode,
				})),
				select(
					"Cache warming (current value is not reported by the agent)",
					"",
					["", "off", "streaming", "idle"],
					mode => (mode ? { type: "set_cache_warming", mode } : undefined),
				),
				h("div", {
					class: "muted",
					style: { fontSize: "13px" },
					text: "For everything else use slash commands (e.g. /settings, /mcp, /plugins) from the composer — they run on the host exactly as in the terminal UI.",
				}),
			],
		});
	}

	openSessionMenu() {
		const item = (label, fn) =>
			h(
				"button",
				{ class: "item", onclick: () => (sheet.close(), fn()) },
				h("div", { class: "grow title", text: label }),
			);
		const sheet = openSheet({
			title: this.state?.sessionName || "Session",
			body: h(
				"div",
				{ class: "list" },
				item("Rename…", async () => {
					const name = await promptSheet("Session name", { value: this.state?.sessionName || "" });
					if (name !== null && (await this.run({ type: "set_session_name", name }))) this.refreshState();
				}),
				item("New session", async () => {
					if (await this.run({ type: "new_session" })) this.afterSessionChange();
				}),
				item("Fork from here", async () => {
					if (await this.run({ type: "fork" }, { ok: "Forked into a new session file" }))
						this.afterSessionChange();
				}),
				item("Browse tree / switch branch", () => this.openTree()),
				item("Compact context…", async () => {
					const instructions = await promptSheet("Compaction instructions (optional)", {
						multiline: true,
						ok: "Compact",
					});
					if (instructions === null) return;
					toast("Compacting…", "", 2000);
					const r = await this.run(
						{ type: "compact", customInstructions: instructions || undefined },
						{ ok: "Compacted", timeout: 0 },
					);
					if (r) this.afterSessionChange();
				}),
				item("Handoff to a fresh context", async () => {
					const r = await this.run({ type: "handoff" }, { timeout: 0 });
					if (r !== undefined) {
						toast(r?.savedPath ? `Saved: ${r.savedPath}` : "Handoff done", "", 4000);
						this.afterSessionChange();
					}
				}),
				item("Export as HTML", async () => {
					const r = await this.run({ type: "export_html" }, { timeout: 120000 });
					const file = typeof r === "string" ? r : r?.path || r?.outputPath;
					if (file) window.open(rawUrl(file, true), "_blank");
					else if (r) toast(JSON.stringify(r), "", 6000);
				}),
				item("Statistics", async () => {
					const r = await this.run({ type: "get_session_stats" });
					if (r) this.showStats(r);
				}),
				item("Copy last reply", async () => {
					const r = await this.run({ type: "get_last_assistant_text" });
					const text = typeof r === "string" ? r : r?.text;
					if (text) copyText(text);
					else toast("No assistant reply yet", "", 1500);
				}),
			),
		});
	}

	showStats(r) {
		const rows = [
			["Session", r.sessionId],
			["User messages", r.userMessages],
			["Assistant messages", r.assistantMessages],
			["Tool calls", r.toolCalls],
			["Input tokens", r.tokens?.input?.toLocaleString()],
			["Output tokens", r.tokens?.output?.toLocaleString()],
			["Cache read", r.tokens?.cacheRead?.toLocaleString()],
			["Cache write", r.tokens?.cacheWrite?.toLocaleString()],
			["Cost", r.cost !== undefined ? `$${r.cost.toFixed(4)}` : undefined],
			["File", r.sessionFile],
		];
		openSheet({
			title: "Statistics",
			body: h(
				"dl",
				{ class: "kv" },
				rows
					.filter(([, v]) => v !== undefined)
					.flatMap(([k, v]) => [h("dt", { text: k }), h("dd", { text: String(v) })]),
			),
		});
	}

	async openTree() {
		const data = await this.run({ type: "get_tree" }, { timeout: 120000 });
		if (!data) return;
		const body = h("div");
		const label = e => {
			if (!e) return "…";
			if (e.type === "message") {
				const m = e.message;
				const text =
					m.role === "assistant"
						? (m.content || [])
								.map(c => (c.type === "text" ? c.text : c.type === "toolCall" ? `⚙ ${c.name}` : ""))
								.join(" ")
						: textOf(m.content) || m.command || "";
				return `${m.role}: ${text.replace(/\s+/g, " ").slice(0, 90)}`;
			}
			return e.type;
		};
		// Only conversation turns are navigable; bookkeeping entries (usage, credentials…) are skipped.
		const shown = e =>
			e.type === "compaction" ||
			e.type === "branch_summary" ||
			(e.type === "message" && ["user", "assistant", "bashExecution", "jsExecution"].includes(e.message.role));
		const activeId = [...this.path].reverse().find(shown)?.id;
		const walk = (nodes, depth) => {
			for (const node of nodes) {
				const entry = node.entry || node;
				const children = node.children || [];
				if (!shown(entry)) {
					walk(children, depth);
					continue;
				}
				const isLeaf = entry.id === activeId;
				const forks = children.filter(c => shown(c.entry || c) || (c.children || []).length).length > 1;
				body.append(
					h(
						"button",
						{
							class: `tree-node${isLeaf ? " leaf" : ""}`,
							style: { paddingLeft: `${Math.min(depth, 12) * 10}px` },
							onclick: async () => {
								sheet.close();
								if (
									!isLeaf &&
									(await this.run({ type: "branch", entryId: entry.id }, { ok: "Switched branch" }))
								)
									this.afterSessionChange();
							},
						},
						h("span", { class: "k", text: forks ? "⑂ " : "" }),
						label(entry),
					),
				);
				walk(children, forks ? depth + 1 : depth);
			}
		};
		walk(data.tree, 0);
		const sheet = openSheet({ title: "Session tree", full: true, body });
	}

	async openSwitchSession() {
		const list = h("div", { class: "list" }, h("div", { class: "empty", text: "Loading…" }));
		const sheet = openSheet({ title: "Switch session", full: true, body: list });
		try {
			const { sessions } = await api(`/api/sessions?cwd=${encodeURIComponent(this.worker.cwd)}&limit=80`);
			list.replaceChildren(
				...(sessions.length
					? sessions.map(s =>
							h(
								"button",
								{
									class: "item",
									onclick: async () => {
										sheet.close();
										if (
											await this.run(
												{ type: "switch_session", sessionPath: s.path },
												{ ok: "Switched session", timeout: 120000 },
											)
										)
											this.afterSessionChange();
									},
								},
								h(
									"div",
									{ class: "grow" },
									h("div", { class: "title trunc", text: s.title || s.firstMessage || "(empty)" }),
									h("div", { class: "meta", text: `${s.messageCount} msgs · ${ago(s.modified)}` }),
								),
							),
						)
					: [h("div", { class: "empty", text: "No other sessions in this directory." })]),
			);
		} catch (error) {
			list.replaceChildren(h("div", { class: "empty", text: error.message }));
		}
	}

	/** Point this pane at a conversation in another directory: reuse a worker already running there, or start one. */
	async openInDirectory() {
		this.host.openDirectory(this.node, this.worker?.cwd);
	}

	entryMenu(entry) {
		const item = (label, fn) =>
			h(
				"button",
				{ class: "item", onclick: () => (sheet.close(), fn()) },
				h("div", { class: "grow title", text: label }),
			);
		const text = entry.type === "message" ? textOf(entry.message.content) : "";
		const sheet = openSheet({
			title: "Message",
			body: h(
				"div",
				{ class: "list" },
				text ? item("Copy text", () => copyText(text)) : null,
				item("Fork new session from here", async () => {
					if (await this.run({ type: "fork", entryId: entry.id }, { ok: "Forked" })) this.afterSessionChange();
				}),
				item("Continue from here (same file)", async () => {
					if (await this.run({ type: "branch", entryId: entry.id }, { ok: "Branched" })) this.afterSessionChange();
				}),
			),
		});
	}

	openTodos() {
		const phases = this.state?.todoPhases || [];
		const icon = { completed: "✓", in_progress: "▶", pending: "○", abandoned: "✕", blocked: "⏸" };
		openSheet({
			title: "Todos",
			body: phases.length
				? phases.map(p =>
						h(
							"div",
							{},
							h("div", { class: "todo-ph", text: p.name }),
							...p.tasks.map(t =>
								h(
									"div",
									{ class: `todo-it ${t.status}` },
									h("span", { class: "st", text: icon[t.status] || "○" }),
									h(
										"div",
										{},
										t.content,
										t.blocker ? h("div", { class: "meta muted", text: `blocked: ${t.blocker}` }) : null,
									),
								),
							),
						),
					)
				: h("div", { class: "empty", text: "No todo list yet. The agent creates one for multi-step work." }),
		});
	}

	openGoal() {
		const g = this.state?.goal?.goal;
		const objective = h("textarea", {
			class: "input",
			rows: 3,
			placeholder: "Objective for goal mode",
			value: g?.objective || "",
		});
		const op = async (name, extra) => {
			const r = await this.run({ type: "goal", op: name, ...extra });
			if (r !== undefined) {
				this.refreshState();
				sheet.close();
			}
		};
		const sheet = openSheet({
			title: "Goal mode",
			body: [
				g
					? h(
							"dl",
							{ class: "kv" },
							h("dt", { text: "Status" }),
							h("dd", { text: g.status }),
							h("dt", { text: "Tokens used" }),
							h("dd", { text: (g.tokensUsed ?? 0).toLocaleString() }),
							h("dt", { text: "Budget" }),
							h("dd", { text: g.tokenBudget ? g.tokenBudget.toLocaleString() : "none" }),
						)
					: null,
				objective,
				h(
					"div",
					{ class: "row", style: { flexWrap: "wrap" } },
					g
						? [
								h("button", { class: "btn", text: "Pause", onclick: () => op("pause") }),
								h("button", { class: "btn", text: "Resume", onclick: () => op("resume") }),
								h("button", { class: "btn danger", text: "Drop", onclick: () => op("drop") }),
							]
						: h("button", {
								class: "btn primary",
								text: "Start goal",
								onclick: () => objective.value.trim() && op("create", { objective: objective.value.trim() }),
							}),
				),
			],
		});
	}

	openPrompt() {
		const s = this.state || {};
		openSheet({
			title: "System prompt & tools",
			full: true,
			body: [
				h("div", { class: "section-title", text: `System prompt (${(s.systemPrompt || []).length} parts)` }),
				...(s.systemPrompt || []).map(p => h("pre", { class: "out", text: p })),
				h("div", { class: "section-title", text: `Tools (${(s.dumpTools || []).length})` }),
				...(s.dumpTools || []).map(t =>
					h(
						"details",
						{},
						h("summary", { text: t.name }),
						h("pre", { class: "out", text: `${t.description}\n\n${JSON.stringify(t.parameters, null, 2)}` }),
					),
				),
			],
		});
	}

	// ── sub-agents ──
	openSubagents() {
		const list = h("div", { class: "list" });
		const sheet = openSheet({
			title: "Sub-agents",
			full: true,
			body: list,
			onClose: () => (this.subagentSheet = null),
		});
		const draw = () => {
			const agents = [...this.subagents.values()].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
			list.replaceChildren(
				...(agents.length
					? agents.map(a =>
							h(
								"div",
								{ class: "card col" },
								h(
									"div",
									{ class: "row" },
									h("b", { class: "grow trunc", text: `${a.agent || "agent"} · ${a.id}` }),
									h("span", {
										class: `badge ${a.status === "running" ? "ok" : a.status === "failed" ? "err" : ""}`,
										text: a.status,
									}),
								),
								h("div", {
									class: "muted",
									style: { fontSize: "14px" },
									text: a.description || a.task || a.progress?.task || "",
								}),
								a.progress?.currentTool
									? h("div", { class: "meta mono", text: `▸ ${a.progress.currentTool}` })
									: null,
								h(
									"div",
									{ class: "row", style: { flexWrap: "wrap" } },
									h("button", {
										class: "btn small",
										text: "Transcript",
										onclick: () => this.openSubagentTranscript(a.id),
									}),
									a.status === "running"
										? [
												h("button", {
													class: "btn small",
													text: "Steer…",
													onclick: async () => {
														const message = await promptSheet("Steer sub-agent", {
															multiline: true,
															ok: "Send",
														});
														if (message)
															this.run(
																{ type: "steer_subagent", subagentId: a.id, message },
																{ ok: "Sent" },
															);
													},
												}),
												h("button", {
													class: "btn small danger",
													text: "Cancel",
													onclick: () =>
														this.run({ type: "cancel_subagent", subagentId: a.id }, { ok: "Cancelled" }),
												}),
											]
										: null,
								),
							),
						)
					: [h("div", { class: "empty", text: "No sub-agents in this session." })]),
			);
		};
		this.subagentSheet = { draw };
		draw();
	}

	async openSubagentTranscript(id) {
		const body = h("div", {}, h("div", { class: "empty", text: "Loading…" }));
		const sheet = openSheet({ title: `Agent ${id}`, full: true, body });
		const data = await this.run({ type: "get_subagent_messages", subagentId: id }, { timeout: 120000 });
		if (!data) return sheet.close();
		const host = new Chat.Mini(this);
		body.replaceChildren(...host.renderMessages(data.messages || []));
	}

	// ── btw (side question) ──
	openBtw() {
		const answer = h("div", { class: "markdown-content" });
		const question = h("textarea", { class: "input", rows: 3, placeholder: "Ask a side question…" });
		let recordId;
		let text = "";
		const sheet = openSheet({
			title: "Side question",
			body: [question, answer],
			footer: [
				h("button", {
					class: "btn",
					text: "Cancel run",
					onclick: () => this.run({ type: "btw_cancel", recordId }),
				}),
				h("button", {
					class: "btn primary",
					text: "Ask",
					onclick: async () => {
						if (!question.value.trim()) return;
						recordId = `btw-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
						text = "";
						answer.textContent = "…";
						const r = await this.run({ type: "btw", question: question.value.trim(), recordId }, { timeout: 0 });
						if (r?.record) answer.innerHTML = md(r.record.answer || r.record.error || "");
					},
				}),
			],
			onClose: () => (this.btwSheet = null),
		});
		this.btwSheet = {
			delta: f => {
				if (f.recordId !== recordId) return;
				text += f.delta;
				answer.innerHTML = md(text);
			},
			record: r => {
				if (r.id === recordId) answer.innerHTML = md(r.answer || r.error || "");
			},
		};
		this.run({ type: "get_btw_history" }).then(d => {
			const last = d?.records?.[d.records.length - 1];
			if (last && !recordId)
				answer.innerHTML = `<div class="muted">Last: ${escapeHtml(last.question)}</div>${md(last.answer || "")}`;
		});
		return sheet;
	}

	// ── accounts ──
	async openAccounts() {
		const data = await this.run({ type: "get_login_providers" });
		if (!data) return;
		const sheet = openSheet({
			title: "Accounts",
			full: true,
			body: h(
				"div",
				{ class: "list" },
				data.providers.map(p =>
					h(
						"div",
						{ class: "row" },
						h(
							"div",
							{ class: "item grow" },
							h(
								"div",
								{ class: "grow" },
								h("div", { class: "title", text: p.name }),
								h("div", {
									class: "meta",
									text: p.authenticated ? "signed in" : p.available ? "not signed in" : "unavailable",
								}),
							),
						),
						h("button", {
							class: "btn small",
							disabled: !p.available,
							text: p.authenticated ? "Add account" : "Log in",
							onclick: async () => {
								sheet.close();
								toast(`Starting login for ${p.name}…`, "", 2500);
								const r = await this.run({ type: "login", providerId: p.id }, { timeout: 0 });
								if (r) toast(`Logged in to ${p.name}`, "", 3000);
							},
						}),
						p.authenticated
							? h("button", {
									class: "btn small danger",
									text: "Log out",
									onclick: () => (sheet.close(), this.openLogout(p)),
								})
							: null,
					),
				),
			),
		});
	}

	async openLogout(p) {
		const data = await this.run({ type: "get_logout_accounts", providerId: p.id });
		if (!data) return;
		const sheet = openSheet({
			title: `Log out of ${p.name}`,
			body: h(
				"div",
				{ class: "list" },
				data.accounts.length
					? data.accounts.map(a =>
							h(
								"button",
								{
									class: "item",
									onclick: async () => {
										if (
											!(await confirmSheet(
												"Log out?",
												`${a.label || a.provider}${a.detail ? `\n${a.detail}` : ""}`,
												{ yes: "Log out", danger: true },
											))
										)
											return;
										sheet.close();
										if (
											await this.run(
												{ type: "logout", providerId: p.id, credentialId: a.credentialId },
												{ ok: "Logged out" },
											)
										)
											this.refreshState();
									},
								},
								h(
									"div",
									{ class: "grow" },
									h("div", { class: "title", text: a.label || a.provider }),
									h("div", { class: "meta", text: a.detail || a.type }),
								),
								a.active ? h("span", { class: "badge ok", text: "active" }) : null,
							),
						)
					: [h("div", { class: "empty", text: "No stored credentials." })],
			),
		});
	}
}

/** Read-only renderer for foreign message lists (sub-agent transcripts) that reuses the chat's renderers. */
Chat.Mini = class {
	constructor(parent) {
		this.parent = parent;
	}

	renderMessages(messages) {
		const results = new Map(
			messages.filter(m => m.role === "toolResult" && m.toolCallId).map(m => [m.toolCallId, m]),
		);
		const saved = { results: this.parent.results, cards: this.parent.toolCards, live: this.parent.live };
		this.parent.results = results;
		this.parent.toolCards = new Map();
		this.parent.live = { msgs: [], tools: new Map() };
		try {
			return messages.map(m => this.parent.renderMessage(null, m)).filter(Boolean);
		} finally {
			this.parent.results = saved.results;
			this.parent.toolCards = saved.cards;
			this.parent.live = saved.live;
		}
	}
};

boot().catch(error => toast(`Boot failed: ${error.message}`, "err", 9000));
