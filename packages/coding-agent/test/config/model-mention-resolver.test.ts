import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import {
	extractPlainModelMentions,
	type LooseModelResolution,
	type LooseModelResolverOptions,
	resolveLooseModelMention,
} from "@oh-my-pi/pi-coding-agent/config/model-mention-resolver";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { formatModelString } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	ModelMentionRegistry,
	type ModelMentionRegistryOptions,
	readModelMentions,
} from "@oh-my-pi/pi-coding-agent/session/model-mentions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

function model(provider: string, id: string, name: string): Model<Api> {
	return buildModel({
		api: "openai-completions",
		baseUrl: "https://example.com",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
		reasoning: true,
		thinking: { mode: "budget", efforts: [Effort.Low, Effort.High] },
		provider,
		id,
		name,
	});
}

const openai = [
	model("openai", "codex-mini-latest", "Codex Mini"),
	model("openai", "gpt-4", "GPT-4"),
	model("openai", "gpt-4.1-mini", "GPT-4.1 mini"),
	model("openai", "gpt-6-astra", "GPT-6 Astra"),
	model("openai", "gpt-6.3-astra-healthcare", "GPT-6.3 Astra Healthcare"),
	model("openai", "gpt-6.3-astra", "GPT-6.3 Astra"),
];
const codex = [
	model("openai-codex", "gpt-6-astra", "GPT-6 Astra"),
	model("openai-codex", "gpt-6.3-astra", "GPT-6.3 Astra"),
];
const anthropic = [
	model("anthropic", "claude-sonnet-4-5", "Claude Sonnet 4.5"),
	model("anthropic", "claude-sonnet-5-6", "Claude Sonnet 5.6"),
	model("anthropic", "claude-opus-4-5", "Claude Opus 4.5"),
	model("anthropic", "claude-opus-5-6", "Claude Opus 5.6"),
];
const google = [
	model("google", "gemini-3-neon", "Gemini 3 Neon"),
	model("google", "gemini-4-neon", "Gemini 4 Neon"),
	model("google-vertex", "gemini-4-neon", "Gemini 4 Neon"),
];
const all = [...openai, ...codex, ...anthropic, ...google];

/** Compact, readable form of a resolution. */
function summarize(resolution: LooseModelResolution): string {
	if (resolution.kind === "none") return "none";
	if (resolution.kind === "resolved") return `${resolution.matchedBy} ${formatModelString(resolution.model)}`;
	return `ambiguous ${resolution.candidates.map(formatModelString).sort().join(" ")}`;
}

const resolve = (query: string, models: readonly Model<Api>[] = all, options?: LooseModelResolverOptions) =>
	summarize(resolveLooseModelMention(query, models, options));

describe("resolveLooseModelMention", () => {
	test("a plain name picks the newest unspecialized model from the preferred provider", () => {
		expect(resolve("gpt", openai)).toBe("token openai/gpt-6.3-astra");
		expect(resolve("GPT", [...openai, ...codex])).toBe("token openai-codex/gpt-6.3-astra");
		expect(resolve(" Sonnet ")).toBe("token anthropic/claude-sonnet-5-6");
		expect(resolve("astra", openai)).toBe("token openai/gpt-6.3-astra");
		expect(resolve("neon")).toBe("token google/gemini-4-neon");
	});

	test("revisions compare numerically, not as text", () => {
		const models = [model("openai", "gpt-6.10", "GPT-6.10"), model("openai", "gpt-6.9", "GPT-6.9")];
		expect(resolve("gpt", models)).toBe("token openai/gpt-6.10");
	});

	test("a configured provider order outranks the default order", () => {
		const options = { providerOrder: ["google-vertex", "openai"] };
		expect(resolve("neon", all, options)).toBe("token google-vertex/gemini-4-neon");
		expect(resolve("gpt-6.3-astra", all, options)).toBe("exact openai/gpt-6.3-astra");
	});

	test("a gateway's prefixed id counts as the same model as the native one", () => {
		const models = [model("openrouter", "anthropic/claude-sonnet-5.6", "Claude Sonnet 5.6"), ...anthropic];
		expect(resolve("sonnet", models)).toBe("token anthropic/claude-sonnet-5-6");
	});

	test("a name shared by distinct models stays ambiguous, one candidate per model", () => {
		const models = [...anthropic, model("openrouter", "anthropic/claude-opus-5.6", "Claude Opus 5.6")];
		expect(resolve("claude", models)).toBe("ambiguous anthropic/claude-opus-5-6 anthropic/claude-sonnet-5-6");
	});

	test("the same id on equally unranked providers stays ambiguous", () => {
		const models = [model("proxy-a", "house-model", "House"), model("proxy-b", "house-model", "House")];
		expect(resolve("house-model", models)).toBe("ambiguous proxy-a/house-model proxy-b/house-model");
		expect(resolve("house", models)).toBe("ambiguous proxy-a/house-model proxy-b/house-model");
		expect(resolve("house", models, { providerOrder: ["proxy-b"] })).toBe("token proxy-b/house-model");
	});

	test("matches whole words only", () => {
		expect(resolve("test")).toBe("none");
		expect(resolve("son")).toBe("none");
		expect(resolve("  ")).toBe("none");
	});

	test("the unclassified bucket is not a name", () => {
		expect(resolve("unknown", [model("proxy", "house-model", "House")])).toBe("none");
	});

	test("naming a variant selects it", () => {
		expect(resolve("healthcare")).toBe("token openai/gpt-6.3-astra-healthcare");
		expect(resolve("mini", [model("openai", "gpt-5.4", "GPT-5.4"), ...openai])).toBe("token openai/gpt-4.1-mini");
	});

	test("exact selectors and ids win over word matches, ignoring case", () => {
		expect(resolve("OpenAI/GPT-6-Astra")).toBe("exact openai/gpt-6-astra");
		expect(resolve("claude-sonnet-4-5")).toBe("exact anthropic/claude-sonnet-4-5");
		expect(resolve("gpt-6-astra")).toBe("exact openai-codex/gpt-6-astra");
	});

	test("a full selector is not captured by a gateway id spelled the same", () => {
		const models = [model("kilo", "openai/gpt-6-astra", "GPT-6 Astra"), ...openai];
		expect(resolve("openai/gpt-6-astra", models, { providerOrder: ["kilo"] })).toBe("exact openai/gpt-6-astra");
	});

	test("models configured for a role win over newer and more preferred ones", () => {
		expect(resolve("sonnet", all, { configuredRoleModelKeys: new Set(["anthropic/claude-sonnet-4-5"]) })).toBe(
			"token anthropic/claude-sonnet-4-5",
		);
		expect(resolve("claude", all, { configuredRoleModelKeys: new Set(["anthropic/claude-opus-5-6"]) })).toBe(
			"token anthropic/claude-opus-5-6",
		);
		// A role model that does not match the name has no say.
		expect(resolve("neon", all, { configuredRoleModelKeys: new Set(["anthropic/claude-opus-5-6"]) })).toBe(
			"token google/gemini-4-neon",
		);
	});

	test("an alias resolves its exact target and never falls back to a word match", () => {
		const aliases = { "Reviewer-Pick": "anthropic/claude-sonnet-5-6", astra: "anthropic/claude-opus-9" };
		expect(resolve("reviewer-pick", all, { aliases })).toBe("alias anthropic/claude-sonnet-5-6");
		expect(resolve("astra", all, { aliases })).toBe("none");
	});

	test("a model that is not available never resolves", () => {
		expect(resolve("sonnet", openai)).toBe("none");
		expect(resolve("anthropic/claude-sonnet-5-6", openai)).toBe("none");
		expect(resolve("gpt", [])).toBe("none");
	});
});

describe("extractPlainModelMentions", () => {
	const extract = (text: string, options?: LooseModelResolverOptions) =>
		extractPlainModelMentions(text, all, options).map(
			({ token, resolution }) => `${token}: ${summarize(resolution)}`,
		);

	test("finds names in order of appearance through prose punctuation", () => {
		expect(extract("Have Astra review it and Neon build it")).toEqual([
			"Astra: token openai-codex/gpt-6.3-astra",
			"Neon: token google/gemini-4-neon",
		]);
		expect(extract('have GPT review it and (then) "Sonnet" build it.')).toEqual([
			"GPT: token openai-codex/gpt-6.3-astra",
			"Sonnet: token anthropic/claude-sonnet-5-6",
		]);
	});

	test("ignores code, URLs, and paths", () => {
		expect(extract("rename `astra` and ``a ` neon`` in https://neon.tech/sonnet, src/opus and neon.ts")).toEqual([]);
		expect(extract("before\n```ts\nconst astra = 1;\n```\nask Neon\n~~~\nsonnet")).toEqual([
			"Neon: token google/gemini-4-neon",
		]);
	});

	test("ignores ordinary words and numbers that occur in model ids", () => {
		expect(extract("fix the test suite")).toEqual([]);
		expect(extract("review the latest mini plan, then fix 4 or 5 of them")).toEqual([]);
	});

	test("lists each resolved model and each ambiguous word once", () => {
		expect(extract("GPT or Astra? gpt! Claude, claude")).toEqual([
			"GPT: token openai-codex/gpt-6.3-astra",
			"Claude: ambiguous anthropic/claude-opus-5-6 anthropic/claude-sonnet-5-6",
		]);
	});
});

describe("ModelMentionRegistry loose mentions", () => {
	let auth: AuthStorage;
	let modelRegistry: ModelRegistry;
	let sessionManager: SessionManager;

	beforeEach(async () => {
		auth = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(auth, "/nonexistent/model-mention-resolver/models.yml");
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(all);
		sessionManager = SessionManager.inMemory();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		auth.close();
	});

	const registryWith = (options?: ModelMentionRegistryOptions, scoped: Model<Api>[] = []) =>
		new ModelMentionRegistry({ sessionManager, modelRegistry, scopedModels: () => scoped }, options);

	test("plain names register agents pinned to the resolved model and effort", () => {
		const mentions = registryWith({ allowLooseMentions: true });
		expect(mentions.register("astra")?.agent).toBe("m1");
		expect(mentions.register("sonnet:high")?.agent).toBe("m2");
		// The full selector names the model already registered through its plain name.
		expect(mentions.register("openai-codex/gpt-6.3-astra")?.agent).toBe("m1");
		expect(
			mentions.sessionAgents().map(({ name, model, thinkingLevel }) => ({ name, model, thinkingLevel })),
		).toEqual([
			{ name: "m1", model: ["openai-codex/gpt-6.3-astra"], thinkingLevel: expect.anything() },
			{ name: "m2", model: ["anthropic/claude-sonnet-5-6:high"], thinkingLevel: Effort.High },
		]);
		// Resume replays the pinned selectors, not the plain names.
		expect(readModelMentions(sessionManager.getBranch()).map(mention => mention.selector)).toEqual([
			"openai-codex/gpt-6.3-astra",
			"anthropic/claude-sonnet-5-6:high",
		]);
	});

	test("plain names stay literal by default", () => {
		const mentions = registryWith();
		expect(mentions.register("astra")).toBeUndefined();
		expect(mentions.register("sonnet:high")).toBeUndefined();
		expect(mentions.register("anthropic/claude-sonnet-5-6:high")?.agent).toBe("m1");
	});

	test("ambiguous, unavailable, and unsupported requests grant nothing", () => {
		const mentions = registryWith({ allowLooseMentions: true });
		expect(mentions.register("claude")).toBeUndefined();
		expect(mentions.register("grok")).toBeUndefined();
		expect(mentions.register("sonnet:max")).toBeUndefined();
		expect(mentions.sessionAgents()).toEqual([]);
		expect(sessionManager.getBranch()).toEqual([]);
	});

	test("an effort that would spell another model's id grants nothing", () => {
		const scoped = [model("house", "solo", "Solo"), model("house", "solo:high", "Other")];
		const mentions = registryWith(
			{ allowLooseMentions: true, looseResolverOptions: () => ({ aliases: { pick: "house/solo" } }) },
			scoped,
		);
		expect(mentions.resolve("pick")?.selector).toBe("house/solo");
		expect(mentions.resolve("pick:high")).toBeUndefined();
		expect(mentions.resolve("pick:low")?.selector).toBe("house/solo:low");
	});

	test("only chat models in the session scope are candidates", () => {
		const image: Model<Api> = { ...model("google", "gemini-9-neon", "Gemini 9 Neon"), kind: "image" };
		const mentions = registryWith({ allowLooseMentions: true }, [image, ...google]);
		expect(mentions.resolve("neon")?.selector).toBe("google/gemini-4-neon");
		expect(mentions.resolve("sonnet")).toBeUndefined();
	});
});
