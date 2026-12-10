import type { ProviderDefinition } from "./types";

export const cortexCodeProvider = {
	id: "cortex-code",
	name: "Snowflake Cortex Code",
} as const satisfies ProviderDefinition;
