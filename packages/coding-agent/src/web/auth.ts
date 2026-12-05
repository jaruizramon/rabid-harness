/**
 * Shared-secret authentication for `rabid web`.
 *
 * The server hands out full control of the machine (shell, files, agent), so
 * every `/api` and `/ws` request must carry the access token, either as the
 * `rabid_web` cookie (set once by visiting `/?token=…` or `POST /api/login`)
 * or as an `Authorization: Bearer` header. Failed attempts are rate-limited
 * per client address.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@rabid/utils/dirs";

export const COOKIE_NAME = "rabid_web";
const COOKIE_MAX_AGE_S = 60 * 60 * 24 * 365;
const MAX_FAILURES = 8;
const LOCKOUT_MS = 60_000;

/** Load the persisted access token, creating it (mode 0600) on first use. */
export function loadOrCreateToken(override?: string): { token: string; file?: string } {
	const explicit = override ?? Bun.env.RABID_WEB_TOKEN;
	if (explicit) {
		if (explicit.length < 16) throw new Error("web token must be at least 16 characters");
		return { token: explicit };
	}
	const file = path.join(getAgentDir(), "web-token");
	try {
		const existing = fs.readFileSync(file, "utf8").trim();
		if (existing.length >= 16) return { token: existing, file };
	} catch {
		// first run
	}
	const token = crypto.randomBytes(24).toString("base64url");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
	return { token, file };
}

function digest(value: string): Buffer {
	return crypto.createHash("sha256").update(value).digest();
}

/** Constant-time string equality over fixed-length digests. */
function safeEqual(a: string, b: string): boolean {
	return crypto.timingSafeEqual(digest(a), digest(b));
}

export class Authenticator {
	readonly #token: string;
	readonly #cookieValue: string;
	readonly #failures = new Map<string, { count: number; until: number }>();

	constructor(token: string) {
		this.#token = token;
		// The cookie is derived, not the token itself, so the token never rests in the browser jar.
		this.#cookieValue = crypto.createHmac("sha256", token).update("rabid-web-cookie").digest("base64url");
	}

	/** Seconds until `ip` may try again, or 0 when it is not locked out. */
	lockedFor(ip: string): number {
		const entry = this.#failures.get(ip);
		if (!entry || entry.until <= Date.now()) return 0;
		return Math.ceil((entry.until - Date.now()) / 1000);
	}

	/** Verify a token guess, recording failures per address. */
	checkToken(ip: string, guess: string): boolean {
		if (this.lockedFor(ip) > 0) return false;
		if (safeEqual(guess, this.#token)) {
			this.#failures.delete(ip);
			return true;
		}
		const entry = this.#failures.get(ip) ?? { count: 0, until: 0 };
		entry.count++;
		if (entry.count >= MAX_FAILURES) {
			entry.count = 0;
			entry.until = Date.now() + LOCKOUT_MS;
		}
		this.#failures.set(ip, entry);
		return false;
	}

	/** True when the request carries a valid cookie or bearer token. */
	isAuthorized(request: Request): boolean {
		const cookie = parseCookies(request.headers.get("cookie"))[COOKIE_NAME];
		if (cookie && safeEqual(cookie, this.#cookieValue)) return true;
		const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
		return bearer !== undefined && safeEqual(bearer, this.#token);
	}

	setCookieHeader(secure: boolean): string {
		return `${COOKIE_NAME}=${this.#cookieValue}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE_S}${secure ? "; Secure" : ""}`;
	}
}

function parseCookies(header: string | null): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const part of header.split(";")) {
		const eq = part.indexOf("=");
		if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
	}
	return out;
}
