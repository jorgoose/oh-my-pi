import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $env } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type { OAuthLoginCallbacks } from "./oauth/types";
import type { ProviderDefinition } from "./types";

const DEFAULT_EXECUTABLE = "cortex";
const EXTERNAL_AUTH_SENTINEL = "<authenticated>";
const MAX_CONNECTIONS_OUTPUT = 1024 * 1024;
const LIST_CONNECTIONS_TIMEOUT_MS = 15_000;

interface CortexConnectionListing {
	activeConnection?: string;
	connections: string[];
}

type ListCortexConnections = (signal?: AbortSignal) => Promise<CortexConnectionListing>;

function configuredCortexFile(): string {
	const explicit = $env.CORTEX_CODE_CONFIG_FILE?.trim();
	if (explicit) return path.resolve(explicit);
	const snowflakeHome = $env.SNOWFLAKE_HOME?.trim();
	return path.join(
		snowflakeHome ? path.resolve(snowflakeHome) : path.join(os.homedir(), ".snowflake"),
		"connections.toml",
	);
}

/** Synchronous availability probe, matching the external credential-chain pattern used by Bedrock and Vertex. */
export function hasCortexConnectionConfig(): boolean {
	const configFile = configuredCortexFile();
	try {
		const stat = fs.statSync(configFile);
		return stat.isFile() && stat.size > 0;
	} catch {
		return false;
	}
}

function requiredPrompt(value: string, field: string): string {
	const trimmed = value.trim();
	if (!trimmed) throw new AIError.ConfigurationError(`${field} is required to configure Cortex Code`);
	if (/\p{C}/u.test(trimmed)) throw new AIError.ConfigurationError(`${field} contains unsupported control characters`);
	return trimmed;
}

function suggestedConnectionName(account: string): string {
	return (
		account
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "snowflake"
	);
}

function normalizeConnectionName(value: string, fallback: string): string {
	const name = value.trim() || fallback;
	if (!/^[A-Za-z0-9_-]+$/.test(name)) {
		throw new AIError.ConfigurationError(
			"Snowflake connection names created by OMP may contain only letters, numbers, underscores, and hyphens",
		);
	}
	return name;
}

async function createCortexConnectionProfile(callbacks: OAuthLoginCallbacks): Promise<string> {
	const configFile = configuredCortexFile();
	try {
		if (fs.statSync(configFile).size > 0) {
			throw new AIError.ConfigurationError(
				`Cortex Code found no usable profiles, but ${configFile} is not empty. Fix that file or set CORTEX_CODE_CONFIG_FILE to another config before retrying.`,
			);
		}
	} catch (error) {
		if (error instanceof AIError.ConfigurationError) throw error;
		if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
	}

	callbacks.onProgress?.("No Snowflake profiles found; creating one through OMP setup.");
	const account = requiredPrompt(
		await callbacks.onPrompt({
			message: "Snowflake account identifier (orgname-accountname):",
			placeholder: "myorg-myaccount",
		}),
		"Snowflake account identifier",
	);
	const user = requiredPrompt(
		await callbacks.onPrompt({
			message: "Snowflake username:",
			placeholder: "me@example.com",
		}),
		"Snowflake username",
	);
	const suggestedName = suggestedConnectionName(account);
	const name = normalizeConnectionName(
		await callbacks.onPrompt({
			message: `Connection profile name; press Enter for "${suggestedName}":`,
			placeholder: suggestedName,
			allowEmpty: true,
		}),
		suggestedName,
	);
	const section = path.basename(configFile).toLowerCase() === "config.toml" ? `connections.${name}` : name;
	const profile = [
		`[${section}]`,
		`account = ${JSON.stringify(account)}`,
		`user = ${JSON.stringify(user)}`,
		'authenticator = "externalbrowser"',
		"client_store_temporary_credential = true",
		"",
	].join("\n");

	try {
		await fs.promises.mkdir(path.dirname(configFile), { recursive: true, mode: 0o700 });
		const handle = await fs.promises.open(configFile, "a", 0o600);
		try {
			const stat = await handle.stat();
			if (stat.size > 0) {
				throw new AIError.ConfigurationError(
					`Refusing to append Cortex Code profile "${name}" because ${configFile} changed during login`,
				);
			}
			await handle.writeFile(profile, "utf8");
			if (process.platform !== "win32") await handle.chmod(0o600);
		} finally {
			await handle.close();
		}
	} catch (error) {
		if (error instanceof AIError.ConfigurationError) throw error;
		throw new AIError.ConfigurationError(
			`Could not write Cortex Code connection profile to ${configFile}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	callbacks.onProgress?.(
		`Created Snowflake profile "${name}" in ${configFile}. Cortex will open browser authentication when this connection is first used.`,
	);
	return name;
}

export function parseCortexConnectionListing(stdout: string): CortexConnectionListing {
	let value: unknown;
	try {
		value = JSON.parse(stdout.trim());
	} catch (error) {
		throw new AIError.ConfigurationError(
			`Cortex Code returned invalid output from \`cortex connections list\`: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new AIError.ConfigurationError("Cortex Code returned an invalid connection listing");
	}
	const record = value as { active_connection?: unknown; connections?: unknown };
	if (!record.connections || typeof record.connections !== "object" || Array.isArray(record.connections)) {
		throw new AIError.ConfigurationError("Cortex Code returned an invalid connection listing");
	}
	const activeConnection =
		typeof record.active_connection === "string" && record.active_connection.trim()
			? record.active_connection.trim()
			: undefined;
	return { activeConnection, connections: Object.keys(record.connections).sort() };
}

async function listCortexConnections(signal?: AbortSignal): Promise<CortexConnectionListing> {
	signal?.throwIfAborted();
	const executable = $env.CORTEX_CODE_CLI_PATH?.trim() || DEFAULT_EXECUTABLE;
	const configFile = $env.CORTEX_CODE_CONFIG_FILE?.trim();
	if (configFile && !["config.toml", "connections.toml"].includes(path.basename(configFile).toLowerCase())) {
		throw new AIError.ConfigurationError(
			"CORTEX_CODE_CONFIG_FILE must be named config.toml or connections.toml for `/login cortex-code`; alternatively set CORTEX_CODE_CONNECTION to select its profile directly.",
		);
	}
	// Cortex 1.1.x advertises --config-file globally but its `connections`
	// subcommand rejects that flag. Point Snowflake's standard config lookup at
	// the same directory instead; normal Cortex agent runs still use the flag.
	const env = configFile ? { ...process.env, SNOWFLAKE_HOME: path.dirname(path.resolve(configFile)) } : undefined;

	let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		child = Bun.spawn([executable, "connections", "list"], {
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		});
	} catch (error) {
		throw new AIError.ConfigurationError(
			`Could not start Cortex Code (${executable}): ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const abort = () => child.kill();
	signal?.addEventListener("abort", abort, { once: true });
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		child.kill();
	}, LIST_CONNECTIONS_TIMEOUT_MS);
	try {
		const [exitCode, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		signal?.throwIfAborted();
		if (timedOut) {
			throw new AIError.ConfigurationError(
				`Timed out after ${LIST_CONNECTIONS_TIMEOUT_MS / 1000}s while listing Cortex Code connections`,
			);
		}
		if (exitCode !== 0) {
			throw new AIError.ConfigurationError(
				`Cortex Code could not list Snowflake connections: ${stderr.trim() || `exit status ${exitCode}`}`,
			);
		}
		if (stdout.length > MAX_CONNECTIONS_OUTPUT) {
			throw new AIError.ConfigurationError("Cortex Code returned an unexpectedly large connection listing");
		}
		return parseCortexConnectionListing(stdout);
	} finally {
		clearTimeout(timeout);
		signal?.removeEventListener("abort", abort);
	}
}

/**
 * OMP login stores only a Snowflake connection profile name. Cortex Code and
 * Snowflake continue to own the profile credentials, refresh, MFA, and SSO.
 */
export async function loginCortexCode(
	callbacks: OAuthLoginCallbacks,
	listConnections: ListCortexConnections = listCortexConnections,
): Promise<string> {
	callbacks.onProgress?.("Reading Snowflake connection profiles from Cortex Code…");
	const listing = await listConnections(callbacks.signal);
	if (listing.connections.length === 0) {
		return createCortexConnectionProfile(callbacks);
	}

	const envConnection = $env.CORTEX_CODE_CONNECTION?.trim();
	const suggested =
		(envConnection && listing.connections.includes(envConnection) ? envConnection : undefined) ??
		(listing.activeConnection && listing.connections.includes(listing.activeConnection)
			? listing.activeConnection
			: listing.connections.length === 1
				? listing.connections[0]
				: undefined);
	if (listing.connections.length === 1 && suggested) {
		callbacks.onProgress?.(`Using Snowflake connection profile "${suggested}".`);
		return suggested;
	}

	const preview = listing.connections.slice(0, 20).join(", ");
	const suffix = listing.connections.length > 20 ? `, … (${listing.connections.length} total)` : "";
	const response = await callbacks.onPrompt({
		message: `Snowflake connection profile (${preview}${suffix})${suggested ? `; press Enter for "${suggested}"` : ""}:`,
		placeholder: suggested ?? listing.connections[0],
		allowEmpty: !!suggested,
	});
	const selected = response.trim() || suggested;
	if (!selected || !listing.connections.includes(selected)) {
		throw new AIError.ConfigurationError(
			`Unknown Snowflake connection profile "${selected ?? ""}". Available profiles: ${preview}${suffix}`,
		);
	}
	callbacks.onProgress?.(`Using Snowflake connection profile "${selected}".`);
	return selected;
}

/** Authentication remains CLI-owned; OMP stores only an optional profile selection. */
export const cortexCodeProvider = {
	id: "cortex-code",
	name: "Snowflake Cortex Code",
	credentialLabel: "Snowflake profile",
	loginSuccessMessage: "Snowflake profile configured; browser sign-in starts when Cortex Code is first used",
	envKeys: () => {
		const connection = $env.CORTEX_CODE_CONNECTION?.trim();
		if (connection) return connection;
		if (hasCortexConnectionConfig()) return EXTERNAL_AUTH_SENTINEL;
	},
	login: (callbacks: OAuthLoginCallbacks) => loginCortexCode(callbacks),
} as const satisfies ProviderDefinition;
