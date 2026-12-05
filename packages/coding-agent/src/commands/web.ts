/**
 * Serve the harness to a browser (phone-first, unsandboxed).
 */

import * as path from "node:path";
import { Command, Flags } from "@rabid/utils/cli";
import { webHelp as commandHelp } from "../cli/command-help";
import { runWebCommand } from "../cli/web-cli";

export default class Web extends Command {
	static description = commandHelp.description;
	static flags = {
		port: Flags.integer({
			char: "p",
			description: "Port to listen on (default 8321, or a free port when 8321 is taken)",
		}),
		host: Flags.string({
			description: "Address to bind; 0.0.0.0 exposes the server to your network",
			default: "0.0.0.0",
		}),
		cwd: Flags.string({ description: "Default project directory offered for new sessions" }),
		token: Flags.string({
			description: "Access token (min 16 chars). Default: generated once, stored in ~/.rabid/agent/web-token",
		}),
		"no-qr": Flags.boolean({ description: "Do not print a QR code for the phone link", default: false }),
		"tls-cert": Flags.string({ description: "TLS certificate (PEM) to serve HTTPS" }),
		"tls-key": Flags.string({ description: "TLS private key (PEM) to serve HTTPS" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Web);
		await runWebCommand({
			host: flags.host ?? "0.0.0.0",
			port: flags.port,
			cwd: path.resolve(flags.cwd ?? process.cwd()),
			token: flags.token,
			tlsCert: flags["tls-cert"],
			tlsKey: flags["tls-key"],
			qr: !flags["no-qr"],
		});
	}
}
