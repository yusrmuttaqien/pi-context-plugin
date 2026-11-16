/**
 * Out-of-band session auto-rename.
 *
 * On a turn boundary, when a trigger fires (the first turn, or every N turns), ask the model
 * to name the session. The conversation is rebuilt from the session with Pi's own converter
 * (up to the leaf captured at request time, i.e. before this turn's reply) and one naming
 * instruction appended, so the prefix is byte-identical to the live turn and the server's
 * prefix cache covers the whole history: the rename costs only the appended instruction plus
 * a short answer. The request is out-of-band: a separate, fire-and-forget call through Pi's
 * model registry that never touches the live session, so there is nothing to hide or clean
 * up. A new user message, a restart, or a model change aborts an in-flight rename.
 *
 * The transport is adapted from pi-prefix-cache-compaction (registry.streamSimple + an
 * onPayload overlay of the captured system / tools / thinking, request-time auth) so this
 * plugin has no dependency on that plugin.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { buildSessionContext, convertToLlm } from "@earendil-works/pi-coding-agent";
import { completeSimple, type Context, type Message } from "@earendil-works/pi-ai/compat";
import { writeFileSync } from "node:fs";
import { buildRenameInstruction } from "./prompts.js";
import { loadSettings, type ContextPluginSettings } from "./settings.js";
import { setPill, clearPill, notify, type UICtx } from "./status.js";
import { wireApi, modelKey, requestHeaders, extractCachedTokens, type ResolvedAuth } from "./provider-call.js";

const PAUSED_CUSTOM_TYPE = "auto-rename-paused";
/** Output cap for the rename request: room for the model's reasoning plus a short name. */
const RENAME_MAX_TOKENS = 4096;

interface AutoRenameState {
	/** Real model turns seen since the last session_start. */
	boundaries: number;
	paused: boolean;
	/** A real model request happened since the last settle (so this turn counts). */
	requested: boolean;
	/** The last captured request (payload + headers) and the model it was captured for. */
	captured?: { payload: Record<string, any>; headers: Record<string, unknown>; modelKey: string };
	/** Leaf entry id at request time (before this turn's reply); rebuilds the cached prefix. */
	leafId?: string | null;
	/** Live (non-copied) reference to the last captured payload, to detect post-capture mutation. */
	liveRef?: Record<string, any>;
	/** Fingerprint of the live payload at capture time. */
	liveFp?: string;
	/** The in-flight out-of-band rename, if any. */
	inFlight?: { controller: AbortController };
}

/** Read the latest persisted pause flag from the session file (most recent entry wins). */
function readPausedFlag(sm: any): boolean {
	const entries = sm?.getEntries?.();
	if (!Array.isArray(entries)) return false;
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e?.type === "custom" && e.customType === PAUSED_CUSTOM_TYPE) return e.data?.paused === true;
	}
	return false;
}

/** Independent copy of the captured request body (pi may still mutate it after the event). */
function copyPayload(p: unknown): Record<string, any> {
	try {
		return JSON.parse(JSON.stringify(p ?? {}));
	} catch {
		return (p ?? {}) as Record<string, any>;
	}
}

/** Strip surrounding quotes/whitespace from a candidate name. */
function stripQuotes(s: string): string {
	return s.replace(/^["'\u201c\u201d]+|["'\u201c\u201d]+$/g, "").trim();
}

/**
 * Compact structural fingerprint of a request payload, to localize where a replayed prefix
 * diverges from what the server actually processed (roles + per-message char lengths).
 */
/**
 * Per-message role/length diff between the live wire messages and the rename's
 * wire messages, to pinpoint exactly where the prefix diverges (debug).
 * Returns e.g. `[0]system/system:19562/19562 [1]user/user:47/50≠`.
 */
function wireMessageDiff(live: unknown, ren: unknown): string {
	const L = (Array.isArray(live) ? live : []) as Array<Record<string, any>>;
	const R = (Array.isArray(ren) ? ren : []) as Array<Record<string, any>>;
	const lens = (m?: Record<string, any>): number => {
		if (!m) return -1;
		if (typeof m.content === "string") return m.content.length;
		if (m.content == null) return 0;
		return JSON.stringify(m.content).length;
	};
	const n = Math.max(L.length, R.length);
	const parts: string[] = [];
	for (let i = 0; i < n; i++) {
		const lr = L[i]?.role ?? "-";
		const rr = R[i]?.role ?? "-";
		const ll = lens(L[i]);
		const rl = lens(R[i]);
		parts.push(`[${i}]${lr}/${rr}:${ll}/${rl}${ll === rl && lr === rr ? "" : "≠"}`);
	}
	return parts.join(" ");
}

function fingerprintPayload(p: Record<string, any>): string {
	const msgs = Array.isArray(p.messages) ? p.messages : [];
	const roles = msgs.map((m: any) => m?.role ?? "?").join(",");
	const lens = msgs
		.map((m: any) => {
			const c = m?.content;
			return typeof c === "string" ? c.length : JSON.stringify(c ?? "").length;
		})
		.join(",");
	const sys = typeof p.system === "string" ? p.system.length : 0;
	const tools = Array.isArray(p.tools) ? p.tools.length : 0;
	return `msgs=${msgs.length} sys=${sys} tools=${tools} roles=[${roles}] lens=[${lens}]`;
}

/**
 * Extract the session name from the model's reply. The instruction asks for a strict JSON
 * object `{"name": "..."}`; parse that first (tolerating an optional code fence or stray
 * prose around it). Fall back to a bare one-line name so a clean non-JSON answer still
 * works, and reject anything longer/multi-line (filler or rambling).
 */
function parseName(raw: string): string | undefined {
	const text = raw.trim();
	if (!text) return undefined;

	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
	const candidate = (fenced ? fenced[1] : text).trim();
	const start = candidate.indexOf("{");
	const end = candidate.lastIndexOf("}");
	if (start >= 0 && end > start) {
		// Looks like JSON: require a valid {"name": "..."} object, else reject (don't guess).
		try {
			const obj = JSON.parse(candidate.slice(start, end + 1));
			if (typeof obj?.name === "string") {
				const name = stripQuotes(obj.name);
				if (name && !name.includes("\n") && name.length <= 80) return name;
			}
		} catch {
			/* invalid JSON -> reject */
		}
		return undefined;
	}

	// No braces: accept only a clean bare one-line name.
	const bare = stripQuotes(text);
	if (!bare || bare.includes("\n") || bare.length > 80) return undefined;
	return bare;
}

/**
 * A prefill / think / respond breakdown of a rename request, as a string to append
 * to the completion notification. prefill = input tokens (split into cache-hit and
 * cold); think = reasoning tokens; respond = the answer tokens. All read from the
 * response `usage`.
 */
function formatBreakdown(d: {
	wallMs: number;
	usage: Record<string, any>;
	finishReason?: string;
	name?: string;
	rawText?: string;
}): string {
	const u = d.usage;
	const cached = extractCachedTokens(u);
	const cold = u.input ?? 0;
	const prefill = cold + cached + (u.cacheWrite ?? 0);
	const think = u.reasoning ?? 0;
	const respond = Math.max(0, (u.output ?? 0) - think);
	const parts = [
		`prefill ${prefill} tok (${cached} cached, ${cold} cold)`,
		`think ${think} tok`,
		`respond ${respond} tok -> ${d.name ? JSON.stringify(d.name) : "(no name)"}`,
	];
	if (d.finishReason) parts.push(`[${d.finishReason}]`);
	parts.push(`${d.wallMs} ms`);
	// On a parse failure, show what the model actually returned so we can see why it didn't parse.
	if (!d.name && d.rawText) parts.push(`reply: ${JSON.stringify(d.rawText.slice(0, 160))}`);
	return parts.join(" · ");
}

function updatePill(ctx: UICtx, state: AutoRenameState): void {
	if (state.paused) setPill(ctx, "auto-rename", "off", "auto-rename: off");
	else if (state.inFlight) setPill(ctx, "auto-rename", "busy", "auto-rename: renaming…");
	else clearPill(ctx, "auto-rename");
}

/**
 * Send the rename request through Pi's model registry (request-time auth, Pi's own message
 * converter), with the captured system / tools / thinking overlaid and one naming instruction
 * appended. Falls back to the pi-ai entrypoint on older Pi builds without `streamSimple`.
 */
async function sendRenameRequest(
	ctx: ExtensionContext,
	model: any,
	context: Context,
	headers: Record<string, string>,
	onPayload: (built: unknown) => Record<string, any>,
	signal: AbortSignal,
): Promise<{ stopReason: string; errorMessage?: string; content?: Array<{ type?: string; text?: string }>; usage?: Record<string, any> }> {
	const registry = ctx.modelRegistry as unknown as { streamSimple?: (m: any, c: any, o: any) => { result(): Promise<any> } };
	if (typeof registry.streamSimple === "function") {
		// Pi >= 0.86: the registry streams with request-time auth exactly like a real turn.
		return await registry.streamSimple(model, context, { maxTokens: RENAME_MAX_TOKENS, headers, signal, onPayload }).result();
	}
	// Pi 0.85: the registry facade cannot stream. Resolve auth through it and call the same
	// pi-ai entrypoint Pi 0.85 uses for its own compaction.
	const { auth, error } = await resolveAuth(ctx);
	if (error) throw new Error(`auth: ${error}`);
	const routed = auth?.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
	return await completeSimple(routed, context, {
		maxTokens: RENAME_MAX_TOKENS,
		headers: { ...headers, ...(auth?.headers ?? {}) },
		apiKey: auth?.apiKey,
		signal,
		onPayload,
	});
}

/** Request-time auth, the same way Pi resolves it for a real turn (older-Pi fallback only). */
async function resolveAuth(ctx: ExtensionContext): Promise<{ auth?: ResolvedAuth; error?: string }> {
	const registry = ctx.modelRegistry as { getApiKeyAndHeaders?: (m: any) => Promise<any> } | undefined;
	if (!ctx.model || typeof registry?.getApiKeyAndHeaders !== "function") return {};
	try {
		const r = await registry.getApiKeyAndHeaders(ctx.model);
		if (!r?.ok) return { error: r?.error ?? "auth resolution failed" };
		return { auth: { apiKey: r.apiKey, headers: r.headers, baseUrl: r.baseUrl } };
	} catch (err) {
		return { error: (err as Error).message };
	}
}

/** The assistant text from an `AssistantMessage` (its `content` blocks, not a `.text` field). */
function textFromMessage(msg: { content?: Array<{ type?: string; text?: string }> }): string {
	const parts: string[] = [];
	for (const block of msg?.content ?? []) {
		if (block?.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("");
}

/** Fire the out-of-band rename: rebuild the conversation from the session and ask for a name. */
async function fireRename(pi: ExtensionAPI, ctx: ExtensionContext, state: AutoRenameState, settings: ContextPluginSettings): Promise<void> {
	const captured = state.captured;
	const model = ctx.model;
	const api = wireApi(model);
	const key = modelKey(model);
	if (!model || !api || !key || !captured?.payload || captured.modelKey !== key) return;

	const controller = new AbortController();
	state.inFlight = { controller };
	updatePill(ctx, state);

	try {
		const instruction = buildRenameInstruction(pi.getSessionName());
		// Rebuild the conversation from the session, up to the leaf captured at request time
		// (before this turn's reply), so the prefix matches the cached one. Pi builds the
		// messages natively; we only overlay the captured system / tools / thinking and append
		// the naming instruction.
		const entries = ctx.sessionManager.getEntries();
		const session = buildSessionContext(entries, state.leafId ?? null);
		const appended: Message = api === "openai-completions"
			? { role: "user", content: instruction, timestamp: 0 }
			: { role: "user", content: [{ type: "text", text: instruction }], timestamp: 0 };
		const messages = [...convertToLlm(session.messages), appended];
		const context: Context = { systemPrompt: "", messages, tools: [] };

		const capturedPayload = captured.payload;
		const debug = settings.autorename?.debug;
		let wireDiff = "";
		const onPayload = (built: unknown): Record<string, any> => {
			const b = built as Record<string, any>;
			// Send the live request's body verbatim (system, tools, thinking fields, max_tokens,
			// stream, ...) with only the messages swapped to the rebuilt prefix + the naming
			// instruction. Matching every other field is what lets the server's prefix cache hit
			// on the shared history. Overriding tool_choice / thinking_budget / max_tokens here
			// is what previously broke the hit: the rename then matched its own previous requests
			// (a separate cache chain), not the live turn's full-prefix entry.
			const body: Record<string, any> = { ...capturedPayload, messages: b.messages };
			if (debug) {
				wireDiff = wireMessageDiff(capturedPayload.messages, body.messages);
				try {
					writeFileSync("/tmp/rename-wire.json", JSON.stringify({ live: capturedPayload, ren: body }, null, 2));
				} catch {
					/* best-effort debug dump */
				}
			}
			return body;
		};

		// Routing/attribution headers only; the credential is resolved at request time by Pi.
		const headers = requestHeaders(api, captured.headers, undefined, {
			...(model.headers ?? {}),
			"x-session-id": ctx.sessionManager.getSessionId(),
		});
		delete headers["content-type"];

		const t0 = Date.now();
		const result = await sendRenameRequest(ctx, model, context, headers, onPayload, controller.signal);
		if (result.stopReason === "error" || result.stopReason === "aborted") {
			throw new Error(result.errorMessage ?? `stop reason ${result.stopReason}`);
		}
		const rawText = textFromMessage(result);
		const name = parseName(rawText);
		const usage = result.usage ?? {};
		let fpNote = "";
		if (debug) {
			const capMsgs = Array.isArray(capturedPayload.messages) ? capturedPayload.messages.length : 0;
			const liveNow = state.liveRef ? fingerprintPayload(state.liveRef) : "(no live ref)";
			const liveCap = state.liveFp ?? "?";
			const mutated = liveCap !== liveNow ? "  [LIVE MUTATED after capture]" : "";
			fpNote = ` · sent ${messages.length} msgs (cap ${capMsgs}) · live ${liveNow}${mutated} · wire ${wireDiff}`;
		}
		const breakdown = debug
			? `${formatBreakdown({ wallMs: Date.now() - t0, usage, finishReason: result.stopReason, name, rawText })}${fpNote}`
			: undefined;
		if (!name) {
			if (breakdown) notify(ctx, `auto-rename: ${breakdown}`);
			return;
		}
		pi.setSessionName(name);
		const cached = extractCachedTokens(usage);
		const msg = `Auto-rename: session renamed${cached > 0 ? ` (prefix cache ${cached} tok)` : ""}.`;
		notify(ctx, breakdown ? `${msg} ${breakdown}` : msg);
	} catch {
		// Out-of-band: a failed or aborted rename is silent (nothing was sent to the session).
	} finally {
		if (state.inFlight?.controller === controller) state.inFlight = undefined;
		updatePill(ctx, state);
	}
}

export function registerAutoRename(pi: ExtensionAPI): void {
	// Single process = one active session, so a single state object is fine; the counters
	// reset on every session_start and the pause flag is restored from the session file.
	const state: AutoRenameState = { boundaries: 0, paused: false, requested: false };

	pi.on("session_start", (_event, ctx) => {
		state.boundaries = 0;
		state.requested = false;
		state.captured = undefined;
		state.leafId = null;
		state.paused = readPausedFlag(ctx.sessionManager);
		if (state.inFlight) {
			state.inFlight.controller.abort();
			state.inFlight = undefined;
		}
		updatePill(ctx, state);
	});

	// Capture the last real request (payload + headers) and the leaf it was built from: the
	// payload supplies the system / tools / thinking to overlay; the leaf rebuilds the prefix.
	pi.on("before_provider_request", (event, ctx) => {
		state.requested = true;
		state.captured = { payload: copyPayload(event.payload), headers: {}, modelKey: modelKey(ctx.model) ?? "" };
		state.leafId = ctx.sessionManager.getLeafId();
		state.liveRef = event.payload as Record<string, any>;
		state.liveFp = fingerprintPayload(event.payload as Record<string, any>);
	});
	pi.on("before_provider_headers", (event, ctx) => {
		if (state.captured) state.captured.headers = { ...(event.headers ?? {}) };
	});

	// Fire the out-of-band rename on the turn boundary, when a trigger fires.
	pi.on("agent_settled", (event, ctx) => {
		if (event.aborted || !state.requested) return;
		state.boundaries += 1;
		state.requested = false;
		if (state.paused || state.inFlight) return;
		const settings = loadSettings();
		const ar = settings.autorename;
		const onFirstTurn = state.boundaries === 1 && ar.runAfterFirstTurn;
		const periodic = ar.refreshTurns >= 1 && state.boundaries % ar.refreshTurns === 0;
		if (!onFirstTurn && !periodic) return;
		void fireRename(pi, ctx, state, settings);
	});

	// A new user message (a real turn, not a command) aborts an in-flight rename.
	pi.on("input", (event, ctx) => {
		const text = event.text.trim();
		if (!state.inFlight || !text || text.startsWith("/")) return;
		state.inFlight.controller.abort();
		state.inFlight = undefined;
		updatePill(ctx, state);
	});

	pi.registerCommand("auto-rename", {
		description: "Toggle session auto-rename (pause / resume)",
		handler: async (_args, ctx) => {
			const settings = loadSettings();
			state.paused = !state.paused;
			pi.appendEntry(PAUSED_CUSTOM_TYPE, { paused: state.paused });
			if (state.paused && state.inFlight) {
				state.inFlight.controller.abort();
				state.inFlight = undefined;
			}
			updatePill(ctx, state);
			notify(
				ctx,
				state.paused
					? "Auto-rename paused. Use /auto-rename to resume."
					: `Auto-rename resumed. Runs after the first turn and every ${settings.autorename?.refreshTurns ?? 5} turns.`,
			);
		},
	});
}
