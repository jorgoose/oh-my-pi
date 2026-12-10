import * as path from "node:path";
import { calculateCost } from "@oh-my-pi/pi-catalog/models";
import { logger } from "@oh-my-pi/pi-utils";
import * as AIError from "../error";
import type { AssistantMessage, Context, Model, StreamFunction, StreamOptions, TextContent } from "../types";
import { AssistantMessageEventStream } from "../utils/event-stream";

export interface CortexCodeOptions extends StreamOptions {
	cwd?: string;
	connection?: string;
	bypass?: boolean;
	plan?: boolean;
}

type CortexJsonEvent = Record<string, unknown>;

export const streamCortexCode: StreamFunction<"cortex-code-cli"> = (
	model: Model<"cortex-code-cli">,
	context: Context,
	options?: CortexCodeOptions,
): AssistantMessageEventStream => {
	const stream = new AssistantMessageEventStream();

	(async () => {
		const startTime = performance.now();
		let firstTokenTime: number | undefined;
		const output: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "cortex-code-cli",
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
		const textBlock: TextContent = { type: "text", text: "" };

		try {
			const prompt = buildCortexPrompt(context);
			const args = buildCortexArgs(model, prompt, options);
			const proc = Bun.spawn(["cortex", ...args], {
				cwd: options?.cwd ?? process.cwd(),
				stdout: "pipe",
				stderr: "pipe",
				env: process.env,
				signal: options?.signal,
			});

			stream.push({ type: "start", partial: output });
			output.content.push(textBlock);
			stream.push({ type: "text_start", contentIndex: 0, partial: output });

			let stdoutRemainder = "";
			for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
				const text = new TextDecoder().decode(chunk);
				stdoutRemainder = emitCortexOutput(text, stdoutRemainder, textBlock, output, stream, () => {
					firstTokenTime ??= performance.now();
				});
			}
			emitCortexOutput("\n", stdoutRemainder, textBlock, output, stream, () => {
				firstTokenTime ??= performance.now();
			});

			const exitCode = await proc.exited;
			if (exitCode !== 0) {
				const stderr = await new Response(proc.stderr as ReadableStream<Uint8Array>).text();
				throw new AIError.ProviderResponseError(
					`Cortex Code CLI exited with ${exitCode}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
					{ provider: model.provider, kind: "runtime" },
				);
			}

			stream.push({ type: "text_end", contentIndex: 0, content: textBlock.text, partial: output });
			calculateCost(model, output.usage);
			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "done", reason: "stop", message: output });
			stream.end();
		} catch (error) {
			logger.error("cortex-code: stream failed", { error: String(error) });
			const result = await AIError.finalize(error, { api: model.api, signal: options?.signal });
			output.stopReason = result.stopReason;
			output.errorStatus = result.status;
			output.errorId = result.id;
			output.errorMessage = result.message;
			output.duration = performance.now() - startTime;
			if (firstTokenTime) output.ttft = firstTokenTime - startTime;
			stream.push({ type: "error", reason: result.stopReason, error: output });
			stream.end();
		}
	})();

	return stream;
};

function buildCortexArgs(model: Model<"cortex-code-cli">, prompt: string, options?: CortexCodeOptions): string[] {
	const args = ["--output-format", "stream-json", "-p", prompt];
	const modelId = model.requestModelId ?? model.id;
	if (modelId !== "auto") args.push("-m", modelId);
	if (options?.connection) args.push("-c", options.connection);
	if (options?.cwd) args.push("-w", path.resolve(options.cwd));
	if (options?.plan) args.push("--plan");
	if (options?.bypass) args.push("--bypass");
	return args;
}

function buildCortexPrompt(context: Context): string {
	const parts: string[] = [];
	if (context.systemPrompt?.length) {
		parts.push(context.systemPrompt.join("\n\n"));
	}
	for (const message of context.messages) {
		if (message.role === "toolResult") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map(part => (part.type === "text" ? part.text : "")).join("");
		if (!text.trim()) continue;
		parts.push(`${message.role.toUpperCase()}:\n${text}`);
	}
	return parts.join("\n\n");
}

function emitCortexOutput(
	chunk: string,
	remainder: string,
	textBlock: TextContent,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	markFirstToken: () => void,
): string {
	const combined = remainder + chunk;
	const lines = combined.split(/\r?\n/);
	const nextRemainder = lines.pop() ?? "";
	for (const line of lines) {
		const delta = parseCortexDelta(line);
		if (!delta) continue;
		markFirstToken();
		textBlock.text += delta;
		stream.push({ type: "text_delta", contentIndex: 0, delta, partial: output });
	}
	return nextRemainder;
}

function parseCortexDelta(line: string): string {
	const trimmed = line.trim();
	if (!trimmed) return "";
	try {
		const event = JSON.parse(trimmed) as CortexJsonEvent;
		return extractCortexText(event);
	} catch {
		return line.endsWith("\n") ? line : `${line}\n`;
	}
}

function extractCortexText(event: CortexJsonEvent): string {
	for (const key of ["delta", "text", "content", "message"]) {
		const value = event[key];
		if (typeof value === "string") return value;
	}
	const data = event.data;
	if (data && typeof data === "object") {
		return extractCortexText(data as CortexJsonEvent);
	}
	return "";
}
