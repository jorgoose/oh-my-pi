import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import * as AIError from "../error";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	StreamFunction,
	StreamOptions,
	TextContent,
	Usage,
} from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";

const DEFAULT_EXECUTABLE = "cortex";
const MAX_DIAGNOSTIC_LENGTH = 16_384;

export interface CortexCodeOptions extends StreamOptions {
	/** Override the Cortex Code executable. Defaults to CORTEX_CODE_CLI_PATH, then `cortex`. */
	executable?: string;
	/** Arguments inserted immediately after the executable. Primarily useful for wrappers and tests. */
	executableArgs?: string[];
	/** Working directory exposed to Cortex Code's built-in coding tools. */
	cwd?: string;
	/** Snowflake connection profile. Defaults to OMP auth selection, then CORTEX_CODE_CONNECTION. */
	connection?: string;
	/** Snowflake connection config passed through to Cortex Code. Defaults to CORTEX_CODE_CONFIG_FILE. */
	configFile?: string;
}

interface CortexRecord {
	type?: string;
	subtype?: string;
	session_id?: string;
	is_error?: boolean;
	result?: string;
	errors?: string[];
	content?: string;
	message?: { content?: Array<{ type?: string; text?: string }> };
	event?: { type?: string; delta?: { type?: string; text?: string } };
	usage?: {
		input_tokens?: number;
		output_tokens?: number;
		cache_creation_input_tokens?: number;
		cache_read_input_tokens?: number;
	};
}

function renderContent(message: Exclude<Message, { role: "toolResult" }>): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.map(part => {
			switch (part.type) {
				case "text":
					return part.text;
				case "thinking":
					return "";
				case "toolCall":
					return `[Called ${part.name} with ${JSON.stringify(part.arguments)}]`;
				case "image":
					return "[Image omitted: Cortex Code stream-JSON prompts accept text only]";
				default:
					return "";
			}
		})
		.filter(Boolean)
		.join("\n");
}

/** Serialize OMP context for Cortex, which owns its own tools and agent loop. */
export function formatCortexPrompt(context: Context): string {
	const sections: string[] = [];
	if (context.systemPrompt?.length) {
		sections.push(`System instructions from the host:\n${context.systemPrompt.join("\n\n")}`);
	}
	for (const message of context.messages) {
		if (message.role === "toolResult") {
			const text = message.content.map(part => (part.type === "text" ? part.text : "[image omitted]")).join("\n");
			sections.push(`Tool result (${message.toolName}):\n${text}`);
			continue;
		}
		const label = message.role === "assistant" ? "Assistant" : message.role === "developer" ? "Developer" : "User";
		sections.push(`${label}:\n${renderContent(message)}`);
	}
	sections.push(
		"Continue from this transcript and complete the user's latest request. You are the active coding agent: inspect and modify the current working directory as needed, then return a concise final response.",
	);
	return sections.join("\n\n");
}

function getPartialText(record: CortexRecord): string {
	if (record.type !== "stream_event" || record.event?.type !== "content_block_delta") return "";
	return record.event.delta?.type === "text_delta" ? (record.event.delta.text ?? "") : "";
}

function getAssistantText(record: CortexRecord): string {
	if (record.type !== "assistant") return "";
	return (
		record.message?.content
			?.filter(part => part.type === "text")
			.map(part => part.text ?? "")
			.join("") ?? ""
	);
}

function applyUsage(usage: Usage, record: CortexRecord): void {
	if (!record.usage) return;
	usage.input = record.usage.input_tokens ?? 0;
	usage.output = record.usage.output_tokens ?? 0;
	usage.cacheWrite = record.usage.cache_creation_input_tokens ?? 0;
	usage.cacheRead = record.usage.cache_read_input_tokens ?? 0;
	usage.totalTokens = usage.input + usage.output + usage.cacheWrite + usage.cacheRead;
}

function diagnosticText(records: CortexRecord[], stderr: string, exitCode: number): string {
	const terminal = records.findLast(record => record.type === "result");
	const parts = [
		...(terminal?.errors ?? []),
		...records.filter(record => record.type === "system_message").map(record => record.content ?? ""),
		stderr.trim(),
	].filter(Boolean);
	return (parts.join("\n") || `Cortex Code exited with status ${exitCode}`).slice(-MAX_DIAGNOSTIC_LENGTH);
}

function createOutput(model: Model<"cortex-code">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "cortex-code",
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

export const streamCortexCode: StreamFunction<"cortex-code"> = (
	model: Model<"cortex-code">,
	context: Context,
	options?: CortexCodeOptions,
) => {
	const stream = new AssistantMessageEventStream();
	void stream.trackLocalWork(
		(async () => {
			const started = performance.now();
			const output = createOutput(model);
			let textBlock: TextContent | undefined;
			let sawPartialText = false;
			let removeAbortListener: (() => void) | undefined;
			try {
				options?.signal?.throwIfAborted();
				const executable = options?.executable ?? Bun.env.CORTEX_CODE_CLI_PATH ?? DEFAULT_EXECUTABLE;
				const argv = [
					executable,
					...(options?.executableArgs ?? []),
					"--input-format",
					"stream-json",
					"--output-format",
					"stream-json",
					"--include-partial-messages",
					"--no-auto-update",
					"--workdir",
					options?.cwd ?? process.cwd(),
				];
				const configFile = options?.configFile ?? Bun.env.CORTEX_CODE_CONFIG_FILE?.trim();
				if (configFile) argv.push("--config-file", configFile);
				const storedConnection = options?.apiKey?.trim();
				const connection =
					options?.connection ??
					(storedConnection && storedConnection !== "<authenticated>" ? storedConnection : undefined) ??
					Bun.env.CORTEX_CODE_CONNECTION?.trim();
				if (connection) argv.push("--connection", connection);
				if (model.id !== "auto") argv.push("--model", model.id);
				const child = Bun.spawn(argv, {
					cwd: options?.cwd ?? process.cwd(),
					stdin: "pipe",
					stdout: "pipe",
					stderr: "pipe",
					windowsHide: true,
				});
				child.stdin.write(
					`${JSON.stringify({
						type: "user",
						message: { role: "user", content: [{ type: "text", text: formatCortexPrompt(context) }] },
					})}\n`,
				);
				child.stdin.end();
				const abort = () => child.kill();
				options?.signal?.addEventListener("abort", abort, { once: true });
				removeAbortListener = () => options?.signal?.removeEventListener("abort", abort);
				stream.push({ type: "start", partial: output });

				const stderrPromise = new Response(child.stderr).text();
				const records: CortexRecord[] = [];
				const handleRecord = (record: CortexRecord): void => {
					// Partial events can be numerous and are fully consumed here; retaining
					// them would make adapter memory grow with every streamed token.
					if (record.type !== "stream_event") records.push(record);
					if (record.session_id && !output.responseId) output.responseId = record.session_id;
					applyUsage(output.usage, record);
					const delta = getPartialText(record);
					if (!delta) return;
					if (!textBlock) {
						textBlock = { type: "text", text: "" };
						output.content.push(textBlock);
						stream.push({ type: "text_start", contentIndex: 0, partial: output });
					}
					textBlock.text += delta;
					sawPartialText = true;
					stream.push({ type: "text_delta", contentIndex: 0, delta, partial: output });
				};
				const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
				let pending = "";
				for (;;) {
					const { value, done } = await reader.read();
					pending += value ?? "";
					let newline = pending.indexOf("\n");
					while (newline >= 0) {
						const line = pending.slice(0, newline).trim();
						pending = pending.slice(newline + 1);
						if (line) {
							let record: CortexRecord;
							try {
								record = JSON.parse(line) as CortexRecord;
							} catch {
								// Some hooks print plain diagnostics; retain them for terminal errors.
								records.push({ type: "system_message", content: line });
								newline = pending.indexOf("\n");
								continue;
							}
							handleRecord(record);
						}
						newline = pending.indexOf("\n");
					}
					if (done) break;
				}
				if (pending.trim()) {
					let record: CortexRecord | undefined;
					try {
						record = JSON.parse(pending) as CortexRecord;
					} catch {
						records.push({ type: "system_message", content: pending.trim() });
					}
					if (record) handleRecord(record);
				}

				const [exitCode, stderr] = await Promise.all([child.exited, stderrPromise]);
				removeAbortListener();
				const terminal = records.findLast(record => record.type === "result");
				if (!terminal) {
					throw new AIError.ProviderResponseError("Cortex Code exited without a terminal result record", {
						provider: model.provider,
						kind: "incomplete-stream",
					});
				}
				if (exitCode !== 0 || terminal?.is_error || terminal?.subtype === "error_during_execution") {
					throw new AIError.ProviderResponseError(diagnosticText(records, stderr, exitCode), {
						provider: model.provider,
						kind: "runtime",
					});
				}

				const finalText = terminal?.result || records.map(getAssistantText).filter(Boolean).at(-1) || "";
				if (!sawPartialText) {
					if (!finalText) {
						throw new AIError.ProviderResponseError("Cortex Code returned no assistant text", {
							provider: model.provider,
							kind: "empty-body",
						});
					}
					textBlock = { type: "text", text: finalText };
					output.content.push(textBlock);
					stream.push({ type: "text_start", contentIndex: 0, partial: output });
					stream.push({ type: "text_delta", contentIndex: 0, delta: finalText, partial: output });
				}
				if (textBlock) stream.push({ type: "text_end", contentIndex: 0, content: textBlock.text, partial: output });
				output.duration = performance.now() - started;
				calculateCost(model, output.usage);
				stream.push({ type: "done", reason: "stop", message: output });
				stream.end();
			} catch (error) {
				removeAbortListener?.();
				const result = await AIError.finalize(error, { api: model.api, signal: options?.signal });
				output.stopReason = result.stopReason;
				output.errorStatus = result.status;
				output.errorId = result.id;
				output.errorMessage = result.message;
				output.duration = performance.now() - started;
				stream.push({ type: "error", reason: result.stopReason, error: output });
				stream.end();
			}
		})(),
	);
	return stream;
};
