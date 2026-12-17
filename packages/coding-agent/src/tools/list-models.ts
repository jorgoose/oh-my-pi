import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { formatModelStringWithRouting } from "../config/model-resolver";
import listModelsDescription from "../prompts/tools/list-models.md" with { type: "text" };
import {
	getPerCallModelAdvertisement,
	listCredentialedPerCallModels,
	parentModelGrantPattern,
	perCallModelOffline,
} from "../task/model-approval";
import { cfgTaskPerCallModel, perCallModelCredentialedEnabled, perCallModelEnabled } from "../task/settings";
import type { ToolSession } from ".";
import type { OutputMeta } from "./output-meta-format";
import { ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";

const listModelsSchema = type({
	"filter?": type("string").describe("case-insensitive substring of provider/model-id"),
});

export interface ListModelsToolDetails {
	/** Whether `task.perCallModel` accepts `model` on task items and in eval agent()/workpool(). */
	perCallModel: { task: boolean; eval: boolean };
	/** Operator-configured chat roles and the selectors each approves. */
	roles: { role: string; patterns: string[] }[];
	/** The caller's own model, when a per-call `model` may name it. */
	parentModel?: string;
	/** `task.perCallModelAllow` entries every approved model must also match. */
	allowlist: string[];
	/** Whether `task.perCallModelCredentialed` approves any credentialed chat model. */
	credentialed: boolean;
	/** Credentialed `provider/model-id[@upstream]` selectors, after `filter`. */
	models: string[];
	/** Credentialed models before `filter`. */
	total: number;
	filter?: string;
	meta?: OutputMeta;
}

/** Lists exactly the models a per-call `model` may name now. */
export class ListModelsTool implements AgentTool<typeof listModelsSchema, ListModelsToolDetails> {
	readonly name = "list_models";
	readonly approval = "read" as const;
	readonly label = "List Models";
	readonly summary = "List the models subagents can be spawned on";
	readonly description = listModelsDescription;
	readonly parameters = listModelsSchema;
	// Strict mode marks every property required, forcing a `filter` on every call.
	readonly strict = false;
	readonly loadMode = "discoverable";
	readonly intent = (args: Partial<typeof listModelsSchema.infer>) =>
		args.filter ? `listing models: ${args.filter}` : "listing models";
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	async execute(
		_toolCallId: string,
		params: typeof listModelsSchema.infer,
		signal?: AbortSignal,
	): Promise<AgentToolResult<ListModelsToolDetails>> {
		const registry = this.#session.modelRegistry;
		if (!registry) throw new ToolError("No model registry is available in this session.");
		if (registry.isBackgroundRefreshPending()) await registry.awaitBackgroundRefresh();
		throwIfAborted(signal);

		const { settings } = this.#session;
		const activeModel = this.#session.getActiveModel?.();
		const perCallModel = { task: perCallModelEnabled(settings, "task"), eval: perCallModelEnabled(settings, "eval") };
		const mode = cfgTaskPerCallModel.get(settings);
		const operatorMode = cfgTaskPerCallModel.get(settings.grantAuthority());
		const lines = [
			`Per-call model: task ${perCallModel.task ? "on" : "off"}, eval ${perCallModel.eval ? "on" : "off"} (task.perCallModel: ${mode === operatorMode ? mode : `${operatorMode}, project: ${mode}`})`,
		];
		if (!perCallModel.task && !perCallModel.eval) {
			lines.push(
				"An operator enables it with task.perCallModel: on (or eval) in the user config (~/.omp/agent/config.yml); project settings cannot.",
			);
		}

		const advertisement = getPerCallModelAdvertisement(settings, activeModel, registry);
		const parentModel =
			activeModel && !advertisement.parentModelWithheld ? parentModelGrantPattern(activeModel) : undefined;
		lines.push("Approved models:");
		for (const { role, patterns } of advertisement.roles) {
			for (const pattern of patterns) lines.push(`  ${pattern} (${role} role)`);
		}
		if (parentModel) lines.push(`  ${parentModel} (your current model)`);
		lines.push("  the selected agent's own model (bundled or user-level agents)");
		if (advertisement.allowlist.length > 0) {
			lines.push(`Allowlist (task.perCallModelAllow): ${advertisement.allowlist.join(", ")}`);
		}

		const credentialed = perCallModelCredentialedEnabled(settings);
		// `models.offline` confines a per-call child to the caller's provider.
		const offlineProvider = perCallModelOffline(settings) ? (activeModel?.provider ?? null) : undefined;
		const available = listCredentialedPerCallModels(settings, registry)
			.filter(model => offlineProvider === undefined || model.provider === offlineProvider)
			.map(formatModelStringWithRouting);
		const filter = params.filter?.trim() || undefined;
		const needle = filter?.toLowerCase();
		const models = needle ? available.filter(selector => selector.toLowerCase().includes(needle)) : available;
		if (credentialed) {
			lines.push("Credentialed models (task.perCallModelCredentialed):");
			if (models.length === 0) lines.push("  (none)");
			for (const selector of models) lines.push(`  ${selector}`);
		} else {
			lines.push(
				"Other credentialed models are not approved. An operator can set task.perCallModelCredentialed: true in the user config (~/.omp/agent/config.yml) to approve any chat model with credentials (project settings cannot).",
			);
		}

		const details: ListModelsToolDetails = {
			perCallModel,
			roles: advertisement.roles,
			allowlist: advertisement.allowlist,
			credentialed,
			models,
			total: available.length,
		};
		if (parentModel) details.parentModel = parentModel;
		if (filter) details.filter = filter;
		return toolResult(details).text(lines.join("\n")).done();
	}
}
