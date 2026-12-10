import { afterEach, beforeAll, describe, expect, it, mock } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CortexCodeOptions } from "@oh-my-pi/pi-ai/providers/cortex-code";
import type { AssistantMessage, AssistantMessageEvent, Context, Model } from "@oh-my-pi/pi-ai/types";

// Provider imports transitively load pi-utils, whose barrel exports the native
// process manager. These tests exercise only the CLI adapter and run in source
// checkouts where the optional Rust development binary may not be built.
mock.module("@oh-my-pi/pi-natives", () => ({
	Process: class {},
	ProcessStatus: { Running: "running", Exited: "exited" },
}));

let formatCortexPrompt: typeof import("@oh-my-pi/pi-ai/providers/cortex-code").formatCortexPrompt;
let streamCortexCode: typeof import("@oh-my-pi/pi-ai/providers/cortex-code").streamCortexCode;
let hasCortexConnectionConfig: typeof import("@oh-my-pi/pi-ai/registry/cortex-code").hasCortexConnectionConfig;
let loginCortexCode: typeof import("@oh-my-pi/pi-ai/registry/cortex-code").loginCortexCode;
let parseCortexConnectionListing: typeof import("@oh-my-pi/pi-ai/registry/cortex-code").parseCortexConnectionListing;

const fixturePath = fileURLToPath(new URL("./fixtures/cortex-code-cli.ts", import.meta.url));
const temporaryPaths: string[] = [];
const originalConfigFile = Bun.env.CORTEX_CODE_CONFIG_FILE;
const originalConnection = Bun.env.CORTEX_CODE_CONNECTION;

const model: Model<"cortex-code"> = {
	id: "auto",
	name: "Cortex Code (auto)",
	api: "cortex-code",
	provider: "cortex-code",
	baseUrl: "cortex-code://local",
	reasoning: false,
	input: ["text"],
	supportsTools: false,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64_000,
	compat: undefined,
};

const context: Context = {
	systemPrompt: ["Respect project instructions."],
	messages: [
		{ role: "user", content: "Inspect the repository.", timestamp: 1 },
		{
			role: "assistant",
			content: [{ type: "text", text: "I will inspect it." }],
			api: "cortex-code",
			provider: "cortex-code",
			model: "auto",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 2,
		},
		{ role: "user", content: "Now make the change.", timestamp: 3 },
	],
};

afterEach(async () => {
	if (originalConfigFile === undefined) delete Bun.env.CORTEX_CODE_CONFIG_FILE;
	else Bun.env.CORTEX_CODE_CONFIG_FILE = originalConfigFile;
	if (originalConnection === undefined) delete Bun.env.CORTEX_CODE_CONNECTION;
	else Bun.env.CORTEX_CODE_CONNECTION = originalConnection;
	await Promise.all(temporaryPaths.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function runFixture(
	fixtureArgs: string[] = [],
	options: Partial<CortexCodeOptions> = {},
): Promise<{
	events: AssistantMessageEvent[];
	result: AssistantMessage;
}> {
	const stream = streamCortexCode(model, context, {
		...options,
		executable: process.execPath,
		executableArgs: [fixturePath, ...fixtureArgs],
		cwd: process.cwd(),
	});
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return { events, result: await stream.result() };
}

describe("Cortex Code provider", () => {
	it("is exposed as a connection-authenticated built-in OMP provider", async () => {
		const { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } = await import("@oh-my-pi/pi-catalog/provider-models");
		const { getOAuthProviders } = await import("@oh-my-pi/pi-ai/oauth");
		const descriptor = PROVIDER_DESCRIPTORS.find(candidate => candidate.providerId === "cortex-code");
		expect(descriptor?.allowUnauthenticated).toBeUndefined();
		expect(DEFAULT_MODEL_PER_PROVIDER["cortex-code"]).toBe("auto");
		expect(descriptor?.createModelManagerOptions({}).staticModels?.[0]).toMatchObject({
			id: "auto",
			api: "cortex-code",
			provider: "cortex-code",
			supportsTools: false,
		});
		expect(getOAuthProviders().find(provider => provider.id === "cortex-code")).toMatchObject({
			name: "Snowflake Cortex Code",
			credentialLabel: "Snowflake profile",
			loginSuccessMessage: "Snowflake profile configured; browser sign-in starts when Cortex Code is first used",
		});
	}, 15_000);

	it("detects an external Snowflake connection file without reading credentials into OMP", async () => {
		const configDir = await mkdtemp(join(tmpdir(), "omp-cortex-config-"));
		temporaryPaths.push(configDir);
		const configFile = join(configDir, "connections.toml");
		Bun.env.CORTEX_CODE_CONFIG_FILE = configFile;
		const { getEnvApiKey } = await import("@oh-my-pi/pi-ai/stream");
		expect(hasCortexConnectionConfig()).toBe(false);
		expect(getEnvApiKey("cortex-code")).toBeUndefined();
		await writeFile(configFile, '[development]\naccount = "example"\n', "utf8");
		expect(hasCortexConnectionConfig()).toBe(true);
		expect(getEnvApiKey("cortex-code")).toBe("<authenticated>");
	});

	it("uses OMP login to validate and select a non-secret Snowflake profile name", async () => {
		const progress: string[] = [];
		let promptMessage = "";
		const callbacks = {
			onAuth: () => {},
			onProgress: (message: string) => progress.push(message),
			onPrompt: async (prompt: { message: string }) => {
				promptMessage = prompt.message;
				return "production";
			},
		};
		const selected = await loginCortexCode(callbacks, async () => ({
			activeConnection: "development",
			connections: ["development", "production"],
		}));
		expect(selected).toBe("production");
		expect(promptMessage).toContain("development, production");
		expect(progress.at(-1)).toContain('"production"');
		expect(
			parseCortexConnectionListing(
				'{"active_connection":"development","connections":{"production":{},"development":{}}}',
			),
		).toEqual({
			activeConnection: "development",
			connections: ["development", "production"],
		});
	});

	it("creates a browser-auth Snowflake profile through OMP login when none exists", async () => {
		const configDir = await mkdtemp(join(tmpdir(), "omp-cortex-onboarding-"));
		temporaryPaths.push(configDir);
		const configFile = join(configDir, "connections.toml");
		Bun.env.CORTEX_CODE_CONFIG_FILE = configFile;
		const answers = ["myorg-myaccount", "me@example.com", ""];
		const progress: string[] = [];

		const selected = await loginCortexCode(
			{
				onAuth: () => {},
				onPrompt: async () => answers.shift() ?? "",
				onProgress: message => progress.push(message),
			},
			async () => ({ connections: [] }),
		);

		expect(selected).toBe("myorg-myaccount");
		expect(await readFile(configFile, "utf8")).toBe(
			'[myorg-myaccount]\naccount = "myorg-myaccount"\nuser = "me@example.com"\nauthenticator = "externalbrowser"\nclient_store_temporary_credential = true\n',
		);
		expect(progress.at(-1)).toContain("open browser authentication");
	});

	it("does not overwrite a non-empty Snowflake config that Cortex cannot parse", async () => {
		const configDir = await mkdtemp(join(tmpdir(), "omp-cortex-invalid-config-"));
		temporaryPaths.push(configDir);
		const configFile = join(configDir, "connections.toml");
		Bun.env.CORTEX_CODE_CONFIG_FILE = configFile;
		await writeFile(configFile, "# existing but invalid for Cortex\n", "utf8");

		await expect(
			loginCortexCode({ onAuth: () => {}, onPrompt: async () => "" }, async () => ({ connections: [] })),
		).rejects.toThrow("is not empty");
		expect(await readFile(configFile, "utf8")).toBe("# existing but invalid for Cortex\n");
	});

	it("serializes the host transcript into a Cortex coding-agent prompt", () => {
		const prompt = formatCortexPrompt(context);
		expect(prompt).toContain("System instructions from the host:\nRespect project instructions.");
		expect(prompt).toContain("User:\nInspect the repository.");
		expect(prompt).toContain("Assistant:\nI will inspect it.");
		expect(prompt).toContain("User:\nNow make the change.");
		expect(prompt).toContain("You are the active coding agent");
	});

	it("sends stream-json on stdin and translates Cortex output into OMP events", async () => {
		const captureDir = await mkdtemp(join(tmpdir(), "omp-cortex-test-"));
		temporaryPaths.push(captureDir);
		const capturePath = join(captureDir, "prompt.txt");

		const { events, result } = await runFixture(["--fixture-capture", capturePath]);

		expect(events.map(event => event.type)).toEqual([
			"start",
			"text_start",
			"text_delta",
			"text_delta",
			"text_end",
			"done",
		]);
		expect(result.content).toEqual([{ type: "text", text: "hello from cortex" }]);
		expect(result.responseId).toBe("fixture-session");
		expect(result.usage).toMatchObject({ input: 11, output: 3, cacheWrite: 2, cacheRead: 5, totalTokens: 21 });
		expect(await readFile(capturePath, "utf8")).toContain("Now make the change.");
	});

	it("passes OMP's selected connection and explicit config file to Cortex", async () => {
		const captureDir = await mkdtemp(join(tmpdir(), "omp-cortex-args-"));
		temporaryPaths.push(captureDir);
		const capturePath = join(captureDir, "args.json");
		const configFile = join(captureDir, "connections.toml");
		await runFixture(["--fixture-capture-args", capturePath], {
			apiKey: "production",
			configFile,
		});

		const args = JSON.parse(await readFile(capturePath, "utf8")) as string[];
		expect(args.slice(args.indexOf("--connection"), args.indexOf("--connection") + 2)).toEqual([
			"--connection",
			"production",
		]);
		expect(args.slice(args.indexOf("--config-file"), args.indexOf("--config-file") + 2)).toEqual([
			"--config-file",
			configFile,
		]);

		delete Bun.env.CORTEX_CODE_CONNECTION;
		const sentinelCapturePath = join(captureDir, "sentinel-args.json");
		await runFixture(["--fixture-capture-args", sentinelCapturePath], { apiKey: "<authenticated>" });
		const sentinelArgs = JSON.parse(await readFile(sentinelCapturePath, "utf8")) as string[];
		expect(sentinelArgs).not.toContain("--connection");
	});

	it("surfaces Cortex terminal diagnostics as an OMP provider error", async () => {
		const { events, result } = await runFixture(["--fixture-error"]);

		expect(events.map(event => event.type)).toEqual(["start", "error"]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("fixture connection failed");
		expect(result.errorMessage).toContain("fixture diagnostic");
	});

	it("rejects a clean process exit without Cortex's terminal result", async () => {
		const { events, result } = await runFixture(["--fixture-incomplete"]);

		expect(events.map(event => event.type)).toEqual(["start", "error"]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("without a terminal result record");
	});
});
beforeAll(async () => {
	({ formatCortexPrompt, streamCortexCode } = await import("@oh-my-pi/pi-ai/providers/cortex-code"));
	({ hasCortexConnectionConfig, loginCortexCode, parseCortexConnectionListing } = await import(
		"@oh-my-pi/pi-ai/registry/cortex-code"
	));
});
