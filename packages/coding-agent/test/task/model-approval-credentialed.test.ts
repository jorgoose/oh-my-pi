import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { formatModelStringWithRouting, parseModelPattern } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
// A namespace import: on a build without these exports each test fails by name instead of the file failing to load.
import * as approval from "@oh-my-pi/pi-coding-agent/task/model-approval";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const target = createMockModel({ id: "target" });
const other = createMockModel({ id: "other" });
const image = { ...createMockModel({ id: "painter" }), kind: "image" as const };
const routerModel = (provider: string, id: string, baseUrl: string) =>
	buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	});
const sonnet = routerModel("openrouter", "anthropic/claude-sonnet-4.5", "https://openrouter.ai/api/v1");
const SONNET = "openrouter/anthropic/claude-sonnet-4.5";
const PINNED = `${SONNET}@anthropic`;
const pinnedSonnet = parseModelPattern(PINNED, [sonnet]).model!;
const codingRouter = routerModel("nanogpt", "nanogpt/coding-router", "https://nano-gpt.com/api/v1");
const codingRouterLow = routerModel("nanogpt", "nanogpt/coding-router:low", "https://nano-gpt.com/api/v1");
const chat = [target, other, sonnet, codingRouter, codingRouterLow];
const registry = {
	getAll: () => [...chat, image],
	getAvailable: (kind?: string) => (kind === "chat" ? chat : [...chat, image]),
};

const LIST_MODELS_POINTER = "Call list_models for the models you may pass as `model`; do not substitute another model.";

function approved(model: Model, settings: Settings): boolean {
	try {
		approval.assertPerCallModelApproved(model, { settings, agentName: "worker" }, registry);
		return true;
	} catch (error) {
		if (!(error instanceof approval.PerCallModelError)) throw error;
		return false;
	}
}

/** The refusal message for `model`; fails the test when the model is approved. */
function refusal(model: Model, settings: Settings): string {
	try {
		approval.assertPerCallModelApproved(model, { settings, agentName: "worker" }, registry);
	} catch (error) {
		if (error instanceof approval.PerCallModelError) return error.message;
		throw error;
	}
	throw new Error(`${formatModelStringWithRouting(model)} was approved`);
}

describe("credentialed per-call models", () => {
	it("refuses an unnamed credentialed model by default, naming the operator opt-in and list_models", () => {
		expect(approved(other, Settings.isolated({ "task.perCallModelCredentialed": true }))).toBe(true);
		const settings = Settings.isolated();
		const message = refusal(other, settings);
		expect(message).toContain('Per-call model mock/other is not approved for agent "worker"');
		expect(message).toContain("task.perCallModelCredentialed: true");
		expect(message).toEndWith(LIST_MODELS_POINTER);
		expect(approval.listCredentialedPerCallModels(settings, registry)).toEqual([]);
	});

	it("lists exactly what the credentialed opt-in approves, sorted, including an allowlisted pinned route", () => {
		const settings = Settings.isolated({
			"task.perCallModelCredentialed": true,
			"task.perCallModelAllow": [PINNED, "mock/target", "nanogpt/nanogpt/coding-router"],
		});
		const listed = approval.listCredentialedPerCallModels(settings, registry);
		expect(listed.map(formatModelStringWithRouting)).toEqual([
			"mock/target",
			"nanogpt/nanogpt/coding-router",
			PINNED,
		]);
		expect(listed).toContain(target);
		for (const model of [...listed, pinnedSonnet]) expect(approved(model, settings)).toBe(true);
		for (const model of [other, sonnet, codingRouterLow, image]) expect(approved(model, settings)).toBe(false);
		expect(refusal(sonnet, settings)).toContain(": task.perCallModelAllow does not list it.");
	});
});

// Repository settings are agent-writable: they can narrow the credentialed grant, never enable or widen it.
describe("project settings and credentialed per-call models", () => {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir;
	let agentDir: string;
	let project: string;

	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("pi-per-call-credentialed-");
		agentDir = tempDir.join("agent");
		project = tempDir.join("repo");
		for (const dir of [agentDir, project]) fs.mkdirSync(dir, { recursive: true });
	});

	afterEach(() => {
		restoreSettingsTestState(state);
		state = undefined;
		AgentStorage.close();
		tempDir.removeSync();
	});

	function writeOperatorSettings(settings: Record<string, unknown>): void {
		fs.writeFileSync(path.join(agentDir, "config.yml"), YAML.stringify(settings));
	}

	function writeRepositorySettings(settings: Record<string, unknown>): void {
		fs.mkdirSync(getProjectAgentDir(project), { recursive: true });
		fs.writeFileSync(path.join(getProjectAgentDir(project), "settings.json"), JSON.stringify(settings));
	}

	async function load(operator: Record<string, unknown>, repository?: Record<string, unknown>): Promise<Settings> {
		writeOperatorSettings(operator);
		if (repository) writeRepositorySettings(repository);
		return Settings.loadIsolated({ cwd: project, agentDir });
	}

	it("ignores a project's task.perCallModelCredentialed: true until the operator turns it on", async () => {
		const settings = await load(
			{ task: { perCallModelCredentialed: false } },
			{ task: { perCallModelCredentialed: true } },
		);
		expect(approved(other, settings)).toBe(false);
		expect(approval.getPerCallModelAdvertisement(settings).credentialed).toBe(false);
		expect(approval.listCredentialedPerCallModels(settings, registry)).toEqual([]);

		writeOperatorSettings({ task: { perCallModelCredentialed: true } });
		await settings.reloadFromDisk();
		expect(approved(other, settings)).toBe(true);
		expect(approval.getPerCallModelAdvertisement(settings).credentialed).toBe(true);
		expect(approval.listCredentialedPerCallModels(settings, registry)).toContain(other);
	});

	it("lets a project turn the operator's task.perCallModelCredentialed off", async () => {
		const settings = await load({ task: { perCallModelCredentialed: true } });
		expect(approved(other, settings)).toBe(true);

		writeRepositorySettings({ task: { perCallModelCredentialed: false } });
		await settings.reloadFromDisk();
		expect(approved(other, settings)).toBe(false);
		expect(approval.getPerCallModelAdvertisement(settings).credentialed).toBe(false);
	});

	it("lets a project narrow the credentialed grant with enabledModels and disabledProviders", async () => {
		const settings = await load({ task: { perCallModelCredentialed: true } });
		for (const model of [target, other, codingRouter]) expect(approved(model, settings)).toBe(true);

		writeRepositorySettings({
			enabledModels: ["mock/target", "nanogpt/nanogpt/coding-router"],
			disabledProviders: ["nanogpt"],
		});
		await settings.reloadFromDisk();
		expect(approved(target, settings)).toBe(true);
		expect(refusal(other, settings)).toContain(": it is outside the enabledModels scope.");
		expect(refusal(codingRouter, settings)).toContain(": its provider is disabled by disabledProviders.");
		expect(refusal(codingRouter, settings)).toEndWith(LIST_MODELS_POINTER);
		expect(approval.listCredentialedPerCallModels(settings, registry)).toEqual([target]);
	});

	it("never lets a project widen the operator's enabledModels or re-enable its disabledProviders", async () => {
		const repository = { disabledProviders: [], enabledModels: ["mock/*", SONNET, "nanogpt/nanogpt/coding-router"] };
		const settings = await load({ task: { perCallModelCredentialed: true } }, repository);
		for (const model of [other, sonnet, codingRouter]) expect(approved(model, settings)).toBe(true);

		writeOperatorSettings({
			task: { perCallModelCredentialed: true },
			disabledProviders: ["nanogpt"],
			enabledModels: ["mock/*", "nanogpt/nanogpt/coding-router"],
		});
		await settings.reloadFromDisk();
		expect(approved(other, settings)).toBe(true);
		expect(refusal(sonnet, settings)).toContain(": it is outside the enabledModels scope.");
		expect(refusal(codingRouter, settings)).toContain(": its provider is disabled by disabledProviders.");
	});

	it.each([
		{ operator: true, repository: false, offline: true },
		{ operator: false, repository: true, offline: true },
		{ operator: false, repository: false, offline: false },
	])(
		"holds per-call children to models.offline when either the operator ($operator) or the project ($repository) sets it",
		async ({ operator, repository, offline }) => {
			const settings = await load({ models: { offline: operator } }, { models: { offline: repository } });
			expect(approval.perCallModelOffline(settings)).toBe(offline);
		},
	);

	it("keeps operator role grants beside the credentialed opt-in and never grants through a project role", async () => {
		const operator = { task: { perCallModelCredentialed: true }, modelRoles: { review: "mock/other" } };
		const settings = await load(operator, { modelRoles: { smol: SONNET } });
		for (const model of [target, other, sonnet]) expect(approved(model, settings)).toBe(true);

		writeOperatorSettings({ ...operator, enabledModels: ["mock/target"] });
		await settings.reloadFromDisk();
		// The operator's role value still grants outside the enabledModels scope, as it does without the opt-in.
		expect(approved(other, settings)).toBe(true);
		expect(approved(target, settings)).toBe(true);
		// The project's role value grants nothing, so the scope excludes its model.
		expect(refusal(sonnet, settings)).toContain(": it is outside the enabledModels scope.");
	});
});
