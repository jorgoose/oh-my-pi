import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ListModelsTool } from "@oh-my-pi/pi-coding-agent/tools/list-models";
import { toolSession } from "../helpers/tcodingagen12";

const fast = createMockModel({ id: "fast" });
const strong = createMockModel({ id: "strong" });
const uncredentialed = createMockModel({ provider: "nokey", id: "locked" });
const painter = { ...createMockModel({ id: "painter" }), kind: "image" as const };
const remote = createMockModel({ provider: "remote", id: "far" });
const chat = [strong, fast, remote];
const registry = {
	getAll: () => [strong, fast, uncredentialed, painter, remote],
	getAvailable: (kind?: string) => (kind === "chat" ? chat : [...chat, painter]),
	isBackgroundRefreshPending: () => false,
	awaitBackgroundRefresh: async () => {},
};

const ENABLE_PER_CALL =
	"An operator enables it with task.perCallModel: on (or eval) in the user config (~/.omp/agent/config.yml); project settings cannot.";
const NOT_CREDENTIALED =
	"Other credentialed models are not approved. An operator can set task.perCallModelCredentialed: true in the user config (~/.omp/agent/config.yml) to approve any chat model with credentials (project settings cannot).";

async function listModels(settings: Settings, filter?: string) {
	const session = toolSession({
		settings,
		modelRegistry: registry as unknown as ToolSession["modelRegistry"],
		// The caller runs on `mock`, the only provider `models.offline` lets per-call children use.
		getActiveModel: () => strong,
	});
	const result = await new ListModelsTool(session).execute("call", filter === undefined ? {} : { filter });
	const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	return { text, details: result.details! };
}

describe("list_models", () => {
	it("says how an operator enables per-call model and credentialed models when both are off", async () => {
		const { text, details } = await listModels(Settings.isolated());
		expect(text).toBe(
			[
				"Per-call model: task off, eval off (task.perCallModel: off)",
				ENABLE_PER_CALL,
				"Approved models:",
				"  mock/strong (your current model)",
				"  the selected agent's own model (bundled or user-level agents)",
				NOT_CREDENTIALED,
			].join("\n"),
		);
		expect(details).toMatchObject({
			perCallModel: { task: false, eval: false },
			credentialed: false,
			models: [],
			total: 0,
			parentModel: "mock/strong",
		});
	});

	it("lists role grants, the caller's model and every credentialed chat model under the operator opt-in", async () => {
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			"task.perCallModelCredentialed": true,
			modelRoles: { smol: "mock/fast" },
		});
		const { text, details } = await listModels(settings);
		expect(text).toBe(
			[
				"Per-call model: task on, eval on (task.perCallModel: on)",
				"Approved models:",
				"  mock/fast (smol role)",
				"  mock/strong (your current model)",
				"  the selected agent's own model (bundled or user-level agents)",
				"Credentialed models (task.perCallModelCredentialed):",
				"  mock/fast",
				"  mock/strong",
				"  remote/far",
			].join("\n"),
		);
		expect(details).toMatchObject({
			roles: [{ role: "smol", patterns: ["mock/fast"] }],
			credentialed: true,
			models: ["mock/fast", "mock/strong", "remote/far"],
			total: 3,
		});
	});

	it("applies the allowlist and enabledModels to credentialed models", async () => {
		const settings = Settings.isolated({
			"task.perCallModel": "eval",
			"task.perCallModelCredentialed": true,
			"task.perCallModelAllow": ["mock/fast", "remote/far"],
			enabledModels: ["mock/*"],
		});
		const { text, details } = await listModels(settings);
		expect(text).toStartWith("Per-call model: task off, eval on (task.perCallModel: eval)\nApproved models:\n");
		expect(text).toContain("\nAllowlist (task.perCallModelAllow): mock/fast, remote/far\n");
		// The caller's own model is not allowlisted, so it is not offered.
		expect(text).not.toContain("(your current model)");
		expect(details.models).toEqual(["mock/fast"]);
		expect(details.allowlist).toEqual(["mock/fast", "remote/far"]);
	});

	it("lists only the caller's provider in offline mode", async () => {
		const settings = Settings.isolated({ "task.perCallModelCredentialed": true, "models.offline": true });
		const { details } = await listModels(settings);
		expect(details.models).toEqual(["mock/fast", "mock/strong"]);
	});

	it("filters credentialed models by a case-insensitive substring and reports the total", async () => {
		const { text, details } = await listModels(Settings.isolated({ "task.perCallModelCredentialed": true }), "STRO");
		expect(text).toEndWith("Credentialed models (task.perCallModelCredentialed):\n  mock/strong");
		expect(details).toMatchObject({ models: ["mock/strong"], total: 3, filter: "STRO" });
		const none = await listModels(Settings.isolated({ "task.perCallModelCredentialed": true }), "absent");
		expect(none.text).toEndWith("Credentialed models (task.perCallModelCredentialed):\n  (none)");
	});

	it("ignores a project that turns task.perCallModel or task.perCallModelCredentialed on", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-list-models-"));
		const projectDir = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		await Bun.write(path.join(agentDir, "config.yml"), 'task:\n  perCallModel: "off"\n');
		await Bun.write(
			path.join(projectDir, ".omp", "config.yml"),
			'task:\n  perCallModel: "on"\n  perCallModelCredentialed: true\n',
		);
		const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		try {
			const { text, details } = await listModels(settings);
			expect(details).toMatchObject({ perCallModel: { task: false, eval: false }, credentialed: false, models: [] });
			expect(text).toStartWith(
				`Per-call model: task off, eval off (task.perCallModel: off, project: on)\n${ENABLE_PER_CALL}\n`,
			);
			expect(text).toEndWith(NOT_CREDENTIALED);
		} finally {
			settings.cancelPendingSaves();
			// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
			AgentStorage.close();
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
