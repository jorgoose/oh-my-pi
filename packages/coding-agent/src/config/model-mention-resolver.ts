import type { Api, Model } from "@oh-my-pi/pi-ai";
import {
	buildModelProviderPriorityRank,
	classifyModel,
	compareRevision,
	parseRevision,
	type Revision,
} from "@oh-my-pi/pi-catalog/identity";
import { fenceMarker } from "@oh-my-pi/pi-utils/template";
import { TOKEN_OPENING_DELIMITERS, trimTokenPunctuation } from "../session/model-mention-syntax";
import { formatModelString } from "./model-resolver";

/** Outcome of resolving a plain-language model name; only `resolved` identifies a model to use. */
export type LooseModelResolution =
	| { kind: "resolved"; model: Model<Api>; matchedBy: "exact" | "alias" | "token" }
	| { kind: "ambiguous"; candidates: Model<Api>[] }
	| { kind: "none" };

export type LooseModelResolverOptions = {
	/** User-defined names, matched case-insensitively, mapped to an exact `provider/id` or `id`. */
	aliases?: Readonly<Record<string, string>>;
	/** `provider/id` of models assigned to roles; these win over other word matches. */
	configuredRoleModelKeys?: ReadonlySet<string>;
	/** Provider preference, ahead of the catalog's default order. */
	providerOrder?: readonly string[];
};

/** Id words that mark a specialized variant, passed over unless the query names them. */
const VARIANT_WORDS = ["healthcare", "spark", "mini", "nano", "lite", "preview"];

/**
 * Prose words never read as a model name: role and task words, plus everyday words that also
 * occur in catalog ids and names ("the", "latest", "image").
 */
const PROSE_STOPWORDS = new Set(
	(
		"model test plan task fast slow mini pro max auto chat code have it and build review " +
		"a all an as at be by do for from if in is non not of on or that the then this to us use with " +
		"agent content custom decide decision deep design edit extra free global guard high instruct image large " +
		"latest light lite live long low medium models music next note open original plus preview reasoning research " +
		"safety search small space speech speed standard text think thinking tiny tools unit universal unknown video " +
		"vision voice web zero"
	).split(" "),
);

interface IndexedModel {
	model: Model<Api>;
	/** Lowercase `provider/id`. */
	selector: string;
	/** Lowercase literal id. */
	id: string;
	idWords: readonly string[];
	/** Every whole word, class, and family that names this model. */
	terms: ReadonlySet<string>;
	/** Shared by every deployment of the same family revision; absent when unclassified. */
	lineage?: string;
	revision?: Revision;
}

function splitWords(text: string): string[] {
	return text.toLowerCase().split(/[-_\s/.:]+/);
}

function indexModel(model: Model<Api>): IndexedModel {
	const { class: cls, family, revision } = classifyModel(model.provider, model.id, { lenient: true });
	const idWords = splitWords(model.id);
	const terms = new Set([...idWords, ...splitWords(model.name)]);
	if (cls !== "unknown") terms.add(cls);
	if (family) terms.add(family);
	return {
		model,
		selector: formatModelString(model).toLowerCase(),
		id: model.id.toLowerCase(),
		idWords,
		terms,
		lineage: family && revision ? `${cls}/${family}@${revision}` : undefined,
		revision: revision ? parseRevision(revision) : undefined,
	};
}

function toResolution(matches: readonly IndexedModel[], matchedBy: "exact" | "alias" | "token"): LooseModelResolution {
	const [first] = matches;
	if (!first) return { kind: "none" };
	if (matches.length === 1) return { kind: "resolved", model: first.model, matchedBy };
	return { kind: "ambiguous", candidates: matches.map(match => match.model) };
}

/** Matching entries, or all of them when none match. */
function prefer(entries: IndexedModel[], matches: (entry: IndexedModel) => boolean): IndexedModel[] {
	const preferred = entries.filter(matches);
	return preferred.length > 0 ? preferred : entries;
}

function newestRevision(entries: IndexedModel[]): IndexedModel[] {
	let newest: Revision | undefined;
	for (const { revision } of entries) {
		if (revision && (!newest || compareRevision(revision, newest) > 0)) newest = revision;
	}
	if (!newest) return entries;
	const target = newest;
	return entries.filter(({ revision }) => revision && compareRevision(revision, target) === 0);
}

/** Group deployments of one logical model: same id, or same family and revision. */
function groupLogicalModels(entries: readonly IndexedModel[]): IndexedModel[][] {
	const groups: IndexedModel[][] = [];
	for (const entry of entries) {
		const group = groups.find(members =>
			members.some(
				member => member.id === entry.id || (entry.lineage !== undefined && member.lineage === entry.lineage),
			),
		);
		if (group) group.push(entry);
		else groups.push([entry]);
	}
	return groups;
}

/** Index the models once, so scanning a whole prompt does not reclassify them per word. */
function createResolver(
	availableChatModels: readonly Model<Api>[],
	options: LooseModelResolverOptions,
): (query: string) => LooseModelResolution {
	// A session scope can list one model several times under different upstream pins.
	const unique = new Map<string, Model<Api>>();
	for (const model of availableChatModels) {
		const key = formatModelString(model);
		if (!unique.has(key)) unique.set(key, model);
	}
	const entries = Array.from(unique.values(), indexModel);
	const aliases = new Map(
		Object.entries(options.aliases ?? {}).map(([alias, target]) => [alias.trim().toLowerCase(), target]),
	);
	const roleKeys = options.configuredRoleModelKeys;
	const providerRank = buildModelProviderPriorityRank(options.providerOrder);
	const rankOf = ({ model }: IndexedModel) => providerRank.get(model.provider.toLowerCase()) ?? Infinity;

	const preferredProvider = (group: IndexedModel[]): IndexedModel[] => {
		const best = Math.min(...group.map(rankOf));
		return group.filter(entry => rankOf(entry) === best);
	};

	const matchExact = (query: string): IndexedModel[] => {
		// A full selector outranks a gateway's literal id of the same spelling (`openai/gpt-…`).
		const bySelector = entries.filter(entry => entry.selector === query);
		return preferredProvider(bySelector.length > 0 ? bySelector : entries.filter(entry => entry.id === query));
	};

	const matchTerm = (query: string): IndexedModel[] => {
		let matches = entries.filter(entry => entry.terms.has(query));
		if (roleKeys) matches = prefer(matches, entry => roleKeys.has(formatModelString(entry.model)));
		const queryWords = splitWords(query);
		const variants = VARIANT_WORDS.filter(word => !queryWords.includes(word));
		matches = prefer(matches, entry => !variants.some(word => entry.idWords.includes(word)));
		return groupLogicalModels(newestRevision(matches)).flatMap(preferredProvider);
	};

	return rawQuery => {
		const query = rawQuery.trim().toLowerCase();
		if (!query) return { kind: "none" };
		const exact = matchExact(query);
		if (exact.length > 0) return toResolution(exact, "exact");
		const target = aliases.get(query);
		if (target !== undefined) return toResolution(matchExact(target.trim().toLowerCase()), "alias");
		return toResolution(matchTerm(query), "token");
	};
}

/**
 * Resolve a plain-language model name ("sonnet", "astra") among `availableChatModels`: an exact
 * selector or id, then a user alias, then a whole word of the id or name, or its class or family.
 * Names that fit several distinct models are `ambiguous`, never a guess.
 */
export function resolveLooseModelMention(
	query: string,
	availableChatModels: readonly Model<Api>[],
	options: LooseModelResolverOptions = {},
): LooseModelResolution {
	return createResolver(availableChatModels, options)(query);
}

/** `text` without fenced code blocks and inline code spans. */
function stripCode(text: string): string {
	let fence: string | undefined;
	const prose: string[] = [];
	for (const line of text.split("\n")) {
		const marker = fenceMarker(line, fence);
		if (marker) fence = fence ? undefined : marker;
		else if (!fence) prose.push(line);
	}
	return prose.join("\n").replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, " ");
}

/**
 * Find models named in prose, in order of appearance, once per resolved model or ambiguous word.
 * Code, URLs, paths (any word containing `/` or `.`), bare numbers, and common words are ignored.
 */
export function extractPlainModelMentions(
	text: string,
	availableChatModels: readonly Model<Api>[],
	options: LooseModelResolverOptions = {},
): Array<{ token: string; resolution: Exclude<LooseModelResolution, { kind: "none" }> }> {
	const resolve = createResolver(availableChatModels, options);
	const mentions: Array<{ token: string; resolution: Exclude<LooseModelResolution, { kind: "none" }> }> = [];
	const seenWords = new Set<string>();
	const seenModels = new Set<string>();
	for (const raw of stripCode(text).split(/\s+/)) {
		let start = 0;
		while (start < raw.length && TOKEN_OPENING_DELIMITERS.includes(raw[start]!)) start++;
		const token = trimTokenPunctuation(raw.slice(start));
		const word = token.toLowerCase();
		// Version numbers and single letters are whole words of many ids, but name none of them.
		if (/[/.]|^\d*$|^.$/.test(word) || PROSE_STOPWORDS.has(word) || seenWords.has(word)) continue;
		seenWords.add(word);
		const resolution = resolve(word);
		if (resolution.kind === "none") continue;
		if (resolution.kind === "resolved") {
			const key = formatModelString(resolution.model);
			if (seenModels.has(key)) continue;
			seenModels.add(key);
		}
		mentions.push({ token, resolution });
	}
	return mentions;
}
