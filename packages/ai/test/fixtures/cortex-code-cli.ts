import { writeFile } from "node:fs/promises";

const args = process.argv.slice(2);
for (const required of [
	"--input-format",
	"--output-format",
	"--include-partial-messages",
	"--no-auto-update",
	"--workdir",
]) {
	if (!args.includes(required)) {
		console.error(`missing ${required}`);
		process.exit(2);
	}
}
const input = await Bun.stdin.text();
const envelope = JSON.parse(input.trim()) as {
	type?: string;
	message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
};
const prompt = envelope.message?.content?.find(part => part.type === "text")?.text;
if (envelope.type !== "user" || !prompt) {
	console.error("missing stream-json user prompt");
	process.exit(2);
}

const captureIndex = args.indexOf("--fixture-capture");
if (captureIndex >= 0 && args[captureIndex + 1]) {
	await writeFile(args[captureIndex + 1], prompt, "utf8");
}
const captureArgsIndex = args.indexOf("--fixture-capture-args");
if (captureArgsIndex >= 0 && args[captureArgsIndex + 1]) {
	await writeFile(args[captureArgsIndex + 1], JSON.stringify(args), "utf8");
}

console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "fixture-session" }));
if (args.includes("--fixture-incomplete")) process.exit(0);
if (args.includes("--fixture-error")) {
	console.log(JSON.stringify({ type: "system_message", content: "fixture diagnostic" }));
	console.log(
		JSON.stringify({
			type: "result",
			subtype: "error_during_execution",
			is_error: true,
			errors: ["fixture connection failed"],
		}),
	);
	process.exit(3);
}

console.log(
	JSON.stringify({
		type: "stream_event",
		event: { type: "content_block_delta", delta: { type: "text_delta", text: "hello " } },
	}),
);
console.log(
	JSON.stringify({
		type: "stream_event",
		event: { type: "content_block_delta", delta: { type: "text_delta", text: "from cortex" } },
	}),
);
console.log(
	JSON.stringify({
		type: "result",
		subtype: "success",
		is_error: false,
		result: "hello from cortex",
		usage: {
			input_tokens: 11,
			output_tokens: 3,
			cache_creation_input_tokens: 2,
			cache_read_input_tokens: 5,
		},
	}),
);
