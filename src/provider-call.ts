/**
 * Out-of-band provider request helpers for the auto-rename module.
 *
 * Adapted from pi-prefix-cache-compaction's core.ts (same guarantees, no dependency). The
 * rename no longer replays a captured request body: it rebuilds the conversation from the
 * session (via Pi's own converter) and sends it through Pi's model registry, so the request
 * is byte-identical to a real turn by construction and the server's prefix cache covers the
 * whole history. These helpers only build the header map and read the response usage.
 */

export type WireApi = "anthropic-messages" | "openai-completions";

/** The model fields this module reads (a subset of Pi's Model). */
export interface ModelLike {
	provider?: string;
	id?: string;
	api?: string;
	baseUrl?: string;
	headers?: Record<string, string | null>;
}

export function wireApi(model: ModelLike | undefined): WireApi | undefined {
	const api = model?.api;
	return api === "anthropic-messages" || api === "openai-completions" ? api : undefined;
}

/** Stable identity of the model a request was captured for (a capture is model-specific). */
export function modelKey(m: ModelLike | undefined): string | undefined {
	if (!m) return undefined;
	return `${m.provider ?? ""}|${m.baseUrl ?? ""}|${m.id ?? ""}`;
}

/**
 * Request fields that can change the rendered prompt. The rebuilt request must carry them
 * exactly as captured: thinking/effort toggles differ per model family and some templates
 * render them into the system prompt, so flipping any of them re-prefills the conversation.
 * (`max_tokens`, `stream`, `stream_options`, sampling are NOT prompt-affecting.)
 */
export const PROMPT_AFFECTING_KEYS = [
	"system",
	"tools",
	// `tool_choice` is deliberately omitted: it is a decode-time constraint, not
	// rendered into the prompt, so overriding it (e.g. to "none" for the rename)
	// does not miss the prefix cache.
	"messages",
	"thinking",
	"reasoning",
	"reasoning_effort",
	"enable_thinking",
	"output_config",
	"chat_template_kwargs",
	"chat_template_args",
	"response_format",
	"model",
	"mm_processor_kwargs",
	"documents",
] as const;

/** What Pi's model registry resolves at request time (`modelRegistry.getApiKeyAndHeaders`). */
export interface ResolvedAuth {
	ok?: boolean;
	apiKey?: string;
	headers?: Record<string, string | null>;
	baseUrl?: string;
}

/** Copy string headers (lower-cased), dropping hop-by-hop ones node:http sets itself. */
function copyHeaders(into: Record<string, string>, from: Record<string, unknown> | undefined): void {
	for (const [k, v] of Object.entries(from ?? {})) {
		if (typeof v !== "string") continue;
		const lower = k.toLowerCase();
		if (lower === "content-length" || lower === "host" || lower === "accept-encoding") continue;
		into[lower] = v;
	}
}

/**
 * Headers for the out-of-band request, layered the way the SDK layers them on a real turn:
 * static model headers, then the captured map (routing / attribution), then Pi's freshly
 * resolved auth, then the API key. The captured map never contains the key (Pi hands it to
 * the SDK after `before_provider_headers`), so auth must be resolved fresh each request.
 * When sent through Pi's registry (`streamSimple`), pass `auth` as undefined: the registry
 * resolves the credential at request time, so it never comes from the capture.
 */
export function requestHeaders(
	api: WireApi,
	captured: Record<string, unknown> | undefined,
	auth: ResolvedAuth | undefined,
	modelHeaders?: Record<string, string | null>,
): Record<string, string> {
	const out: Record<string, string> = {};
	copyHeaders(out, modelHeaders);
	copyHeaders(out, captured);
	if (auth?.ok !== false) copyHeaders(out, auth?.headers);
	const key = auth?.apiKey;
	if (key && !out.authorization && !out["x-api-key"]) {
		if (api === "openai-completions" || key.startsWith("sk-ant-oat")) out.authorization = `Bearer ${key}`;
		else out["x-api-key"] = key;
	}
	out["content-type"] = "application/json";
	return out;
}

/** Tokens served from the server's prefix cache, from Pi's normalized response usage. */
export function extractCachedTokens(usage: Record<string, any>): number {
	if (!usage) return 0;
	return usage.cacheRead ?? usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? 0;
}
