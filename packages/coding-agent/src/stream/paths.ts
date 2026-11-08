import { ipcEndpoint } from "@rabid/natives";
import { getDaemonRuntimeDir } from "@rabid/utils";
import { canonicalProjectDir } from "../launch/paths";

/**
 * Resolve the local IPC endpoint `rabid stream` listens on for one project
 * directory. Shares the daemon broker's canonical-cwd hashing so every rabid
 * process in the same directory agrees on the endpoint.
 */
export async function streamSocketEndpoint(projectDir: string): Promise<string> {
	return ipcEndpoint(getDaemonRuntimeDir(await canonicalProjectDir(projectDir)), "stream");
}
