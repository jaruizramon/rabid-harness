/**
 * `rabid web` command handler: start the browser front end and print how to reach it.
 */
import * as os from "node:os";
import chalk from "@rabid/utils/chalk";
import { renderQrTerminal } from "../web/qr";
import { type RunningWebServer, startWebServer } from "../web/server";

export interface WebCommandArgs {
	host: string;
	/** Explicit port; `undefined` tries {@link DEFAULT_WEB_PORT} then lets the kernel choose. */
	port?: number;
	cwd: string;
	token?: string;
	tlsCert?: string;
	tlsKey?: string;
	/** Print a QR code for the first reachable address (default true). */
	qr?: boolean;
}

export const DEFAULT_WEB_PORT = 8321;

/** Ports owned by other services on this machine; never bound, even when idle. */
const RESERVED_PORTS = new Set([8080, 8090, 8101, 37900]);

function lanAddresses(): string[] {
	const out: string[] = [];
	for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
		for (const addr of addrs ?? []) {
			if (addr.family === "IPv4" && !addr.internal) out.push(`${addr.address} (${name})`);
		}
	}
	return out;
}

async function listen(args: WebCommandArgs): Promise<RunningWebServer> {
	const base = { host: args.host, cwd: args.cwd, token: args.token, tlsCert: args.tlsCert, tlsKey: args.tlsKey };
	if (args.port !== undefined) return startWebServer({ ...base, port: args.port });
	try {
		return await startWebServer({ ...base, port: DEFAULT_WEB_PORT });
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EADDRINUSE")) throw error;
		return startWebServer({ ...base, port: 0 });
	}
}

export async function runWebCommand(args: WebCommandArgs): Promise<void> {
	if (args.port !== undefined && RESERVED_PORTS.has(args.port)) {
		throw new Error(`port ${args.port} is reserved for another service on this machine`);
	}
	if (Boolean(args.tlsCert) !== Boolean(args.tlsKey))
		throw new Error("--tls-cert and --tls-key must be given together");

	const server = await listen(args);
	const scheme = server.secure ? "https" : "http";
	const link = (host: string) => `${scheme}://${host}:${server.port}/?token=${server.token}`;
	const exposed = args.host === "0.0.0.0" || args.host === "::";

	console.log(chalk.bold("rabid web") + chalk.dim(`  listening on ${args.host}:${server.port}`));
	console.log("");
	console.log("Open on this machine:");
	console.log(`  ${chalk.cyan(link("localhost"))}`);
	if (exposed) {
		const lans = lanAddresses();
		if (lans.length) {
			console.log("From your phone (same network / tailnet):");
			for (const lan of lans)
				console.log(`  ${chalk.cyan(link(lan.split(" ")[0]!))}  ${chalk.dim(lan.split(" ")[1])}`);
		}
		if (!server.secure) {
			console.log("");
			console.log(
				chalk.yellow(
					"Traffic is plain HTTP: anyone on the network path can read the token and the session. Use a trusted LAN, a tailnet, or --tls-cert/--tls-key.",
				),
			);
		}
	}
	if (args.qr !== false) {
		const target = exposed ? (lanAddresses()[0]?.split(" ")[0] ?? "localhost") : "localhost";
		try {
			console.log("");
			console.log(renderQrTerminal(link(target), "L"));
		} catch {
			// URL too long for the built-in encoder; the links above still work.
		}
	}
	console.log("");
	console.log(
		chalk.dim(
			`Token: ${server.tokenFile ?? "from --token / RABID_WEB_TOKEN"}. Anyone holding it has full shell access as ${os.userInfo().username}.`,
		),
	);
	console.log(chalk.dim("Ctrl+C stops the server and every agent process it started."));

	const shutdown = async () => {
		await server.stop();
		process.exit(0);
	};
	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());
	await new Promise<void>(() => {});
}
