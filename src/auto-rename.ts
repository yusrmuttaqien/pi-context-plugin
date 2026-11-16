/**
 * Auto-rename: ghost-forced session naming.
 *
 * Uses the same inject → force → harvest → mask pattern as Ghost-Fold:
 * 1. At a configured boundary interval, inject a hidden `custom_message`
 *    requesting the model to call `set_session_name`.
 * 2. `continue: true` forces one extra model round.
 * 3. At the follow-up settle, detect the tool call, harvest the name,
 *    call `pi.setSessionName()`, and mask the forced trio via `context_edit`.
 *
 * Keeping the forced round out of the TUI and future model context:
 * - `set_session_name` returns `terminate: true`, so the agent loop stops
 *   after the tool result and the model never emits a follow-up assistant
 *   message for the rename turn.
 * - The tool uses a self shell with empty call/result renderers, so its
 *   row renders zero lines (live, streaming, and on session resume).
 * - A `message_end` handler strips text/thinking from the forced assistant
 *   message while the rename is pending; extensions emit before the TUI
 *   listener and the replacement mutates the same object the TUI renders,
 *   so the bubble collapses to zero lines.
 * - The `context_edit` mask omits the injected message, the forced
 *   assistant message, and the tool result from future model context.
 *
 * Config: `autorename.runAfterFirstTurn` / `autorename.refreshTurns` in
 * pi-context-plugin-config.json.
 *   0 = one-shot (first boundary only)
 *   N = every N boundaries
 */

import { Type } from "typebox";
import { promises as fs } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { loadSettings } from "./settings.js";
import { buildRenameInstruction } from "./prompts.js";
import { clearPill, notify, setPill, type UICtx } from "./status.js";

const RENAME_CUSTOM_TYPE = "auto-rename";
const RENAME_TOOL = "set_session_name";
/**
 * CustomEntry type used to persist the per-session paused flag. A CustomEntry
 * does NOT participate in LLM context (unlike custom_message), so it is an
 * invisible per-session state marker. The latest entry of this type wins.
 */
const PAUSED_CUSTOM_TYPE = "auto-rename-paused";

interface RenameState {
  /** Total non-rename boundaries seen this session. */
  boundaries: number;
  /** True between injection and mask. */
  pendingRename: boolean;
  /** True after a successful one-shot rename (for refreshTurns=0). */
  hasRenamed: boolean;
  /**
   * Messages held while a rename is in flight (sent during the forced round).
   * Consumed in the `input` handler (not queued) and re-sent via
   * `pi.sendUserMessage` once the rename settles, so they wait for the rename
   * instead of being absorbed into it.
   */
  held: Array<{ text: string; images?: unknown[] }>;
  /**
   * Whether auto-rename is paused for this session. Persisted via a
   * CustomEntry so it survives reloads and session switches. Pausing blocks
   * NEW rename rounds; an in-flight rename (pendingRename) still completes.
   */
  paused: boolean;
}

/**
 * Read the latest persisted pause flag from the session file. The most recent
 * CustomEntry of PAUSED_CUSTOM_TYPE wins. Returns false (not paused) when there
 * is none, so a fresh session starts unpaused.
 */
function readPausedFlag(sm: any): boolean {
  const entries = sm?.getEntries?.();
  if (!Array.isArray(entries)) return false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "custom" && e.customType === PAUSED_CUSTOM_TYPE) {
      return e.data?.paused === true;
    }
  }
  return false;
}

/**
 * Find the forced trio in the session file: the most recent auto-rename
 * injection, the first assistant message after it (harvesting the name),
 * and the first tool result after that.
 *
 * Earlier rename cycles' entries stay in the raw file (context_edit omits
 * them from context without deleting), so the injection must be located
 * by walking backwards, not forwards.
 */
async function findForcedTrio(sessionFile: string): Promise<{
  injectedId: string | null;
  assistantId: string | null;
  toolResultId: string | null;
  harvestedName: string | null;
}> {
  let text: string;
  try {
    text = await fs.readFile(sessionFile, "utf8");
  } catch {
    return { injectedId: null, assistantId: null, toolResultId: null, harvestedName: null };
  }

  const lines = text.split("\n").filter((l) => l.trim());
  const parsed: any[] = [];
  for (const line of lines) {
    try {
      parsed.push(JSON.parse(line));
    } catch {
      continue;
    }
  }

  let injectedIdx = -1;
  for (let i = parsed.length - 1; i >= 0; i--) {
    if (parsed[i].type === "custom_message" && parsed[i].customType === RENAME_CUSTOM_TYPE) {
      injectedIdx = i;
      break;
    }
  }
  if (injectedIdx < 0) {
    return { injectedId: null, assistantId: null, toolResultId: null, harvestedName: null };
  }

  let assistantId: string | null = null;
  let toolResultId: string | null = null;
  let harvestedName: string | null = null;

  for (let i = injectedIdx + 1; i < parsed.length; i++) {
    const e = parsed[i];
    if (!assistantId) {
      if (e.type === "message" && e.message?.role === "assistant") {
        assistantId = e.id ?? null;
        // Check for the tool call
        const content = e.message?.content;
        if (Array.isArray(content)) {
          const toolCall = content.find(
            (p: any) => p.type === "toolCall" && p.name === RENAME_TOOL,
          );
          if (toolCall?.arguments?.name) {
            harvestedName = String(toolCall.arguments.name);
          }
        }
      }
    } else if (
      !toolResultId &&
      e.type === "message" &&
      e.message?.role === "toolResult" &&
      e.message?.toolName === RENAME_TOOL
    ) {
      toolResultId = e.id ?? null;
    }
  }

  return {
    injectedId: parsed[injectedIdx].id ?? null,
    assistantId,
    toolResultId,
    harvestedName,
  };
}

/**
 * Physically remove the forced rename block from the session file, if it is a
 * safe contiguous tail. Returns true on success (block removed and the file
 * rewritten), false if it can't be done safely (caller falls back to
 * context_edit masking).
 *
 * The block is everything from the auto-rename injection to the current
 * leaf: the injected custom_message, the forced assistant message, the
 * session_info name entry(ies), the tool result, and any trailing
 * context_edit entries. At the follow-up settle it is a contiguous tail of
 * the session tree (no user message has been appended since the injection).
 * We verify that before truncating.
 *
 * The session name is preserved by appending a fresh session_info entry after
 * the truncation, so the title survives a reload.
 */
function tryPhysicalRemoval(
  sm: any,
  trio: { injectedId: string | null; harvestedName: string | null },
): boolean {
  try {
    const fileEntries = sm?.fileEntries;
    if (!Array.isArray(fileEntries)) return false;

    const injectedIndex = fileEntries.findIndex((e) => e.id === trio.injectedId);
    if (injectedIndex < 0) return false;

    // Safety: the block must be a contiguous tail containing no user message.
    // A user message in the range means a new turn started after the injection
    // (queued input), so the block is no longer a clean tail.
    for (let i = injectedIndex; i < fileEntries.length; i++) {
      const e = fileEntries[i];
      if (e.type === "message" && e.message?.role === "user") return false;
    }

    // Truncate the block out of the in-memory entries.
    fileEntries.splice(injectedIndex);
    // Rebuild the index; leafId becomes the entry just before the block.
    sm._buildIndex();

    // Preserve the session name with a fresh session_info entry (becomes the
    // new leaf). getSessionName() reads the latest session_info entry, so the
    // title survives a reload.
    if (trio.harvestedName) sm.appendSessionInfo(trio.harvestedName);

    // Rewrite the file to match the truncated in-memory state.
    sm._rewriteFile();
    return true;
  } catch {
    // Leave state untouched; caller falls back to masking.
    return false;
  }
}

export function registerAutoRename(pi: ExtensionAPI): void {
  const state: RenameState = {
    boundaries: 0,
    pendingRename: false,
    hasRenamed: false,
    held: [],
    // Restored from the persisted flag in session_start (below).
    paused: false,
  };

  // Restore the persisted pause flag for this session (survives reload/switch).
  // ctx.sessionManager is available here; pi (the factory arg) is not.
  pi.on("session_start", (_event, ctx) => {
    // Per-session counters reset on every session; the pause flag is restored
    // from the persisted CustomEntry. pendingRename is left as-is so an
    // in-flight rename still completes (agent_settled resets it if the run was
    // aborted before the follow-up settle ran).
    state.boundaries = 0;
    state.hasRenamed = false;
    state.held = [];
    state.paused = readPausedFlag(ctx.sessionManager);
    syncStatus(ctx);
  });

  // Reflect the pause state in the footer/status bar. Shown only while paused
  // (cleared when active) so it doesn't clutter the bar during normal use.
  const syncStatus = (ctx: UICtx) => {
    if (state.paused) setPill(ctx, "auto-rename", "off", "auto-rename: off");
    else if (state.held.length > 0)
      setPill(ctx, "auto-rename", "busy", `auto-rename: renaming… ${state.held.length} held`);
    else clearPill(ctx, "auto-rename");
  };

  // Toggle (or set) the per-session pause flag. Persists via appendEntry so it
  // survives reloads and session switches. Returns the new state.
  const setPaused = (next: boolean): boolean => {
    state.paused = next;
    pi.appendEntry(PAUSED_CUSTOM_TYPE, { paused: next });
    return next;
  };

  // Per-session auto-rename toggle. No arg = toggle; on/off/status = explicit.
  pi.registerCommand("auto-rename", {
    description:
      "Toggle auto-rename for this session (on/off/status). Pausing blocks new " +
      "renames; an in-flight rename still completes.",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      let next: boolean;
      if (arg === "on") next = false;
      else if (arg === "off") next = true;
      else if (arg === "status" || arg === "state") {
        ctx.ui.notify(
          state.paused ? "Auto-rename: paused." : "Auto-rename: active.",
          "info",
        );
        return;
      } else {
        next = !state.paused;
      }
      setPaused(next);
      syncStatus(ctx);
      ctx.ui.notify(
        next ? "Auto-rename paused." : "Auto-rename resumed.",
        "info",
      );
    },
  });

  // Zero-line component: an empty Text renders no rows, which makes the
  // self-shell tool row collapse entirely (see ToolExecutionComponent).
  const emptyLine = () => new Text("", 0, 0);

  // Register the tool (stable — registered once at load).
  pi.registerTool({
    name: RENAME_TOOL,
    label: "Set Session Name",
    description:
      "Set or update the session name. Call this when the session topic has become clear or has shifted. " +
      "Keep it 5-10 words, concise, no quotes.",
    parameters: Type.Object({
      name: Type.String({
        description: "The session name (5-10 words).",
        maxLength: 80,
      }),
    }),
    // Self shell + empty slot renderers: the call, result, and any
    // streaming state all render zero lines in the TUI.
    renderShell: "self",
    renderCall: () => emptyLine(),
    renderResult: () => emptyLine(),
    async execute(_toolCallId, params) {
      const name = (params as { name: string }).name;
      pi.setSessionName(name);
      return {
        content: [{ type: "text", text: `Session name set to: "${name}"` }],
        // Required by AgentToolResult; unused here (the renderer ignores it).
        details: undefined,
        // Stop the loop after this tool result so the model never emits a
        // follow-up assistant message for the forced rename round.
        terminate: true,
      };
    },
  });

  // While a rename is pending, strip text/thinking from the assistant
  // message that carries the set_session_name call. The replacement is
  // applied before the TUI sees message_end and mutates the same message
  // object the TUI renders, so the bubble shows nothing.
  pi.on("message_end", async (event) => {
    const msg = event.message;
    if (!state.pendingRename || msg.role !== "assistant") return;
    const content = msg.content;
    // Keep only the set_session_name call(s). The model was told to call
    // exactly one; anything else (text, thinking, a stray tool call) is
    // dropped so the forced round leaves nothing visible. Dropping a stray
    // tool call also stops it from executing. If there is no rename call at
    // all, the whole message is hidden (empty bubble, zero lines).
    const renameCalls = content.filter(
      (c: any) => c.type === "toolCall" && c.name === RENAME_TOOL,
    );
    if (renameCalls.length > 0 && content.length === renameCalls.length) return;
    return { message: { ...msg, content: renameCalls } };
  });

  // Hold messages sent while a rename is in flight. Returning "handled"
  // consumes the message (Pi does not queue it), so it waits for the rename
  // instead of being absorbed into the forced round. Re-sent from
  // agent_settled below.
  pi.on("input", (event, ctx) => {
    if (!state.pendingRename) return;
    if (event.source === "extension") return; // our own re-injection
    if (event.text.startsWith("/")) return; // commands run separately
    state.held.push({ text: event.text, images: event.images });
    syncStatus(ctx);
    ctx.ui.notify("Auto-rename: your message will be sent after the rename.", "info");
    return { action: "handled" };
  });

  // Shared cleanup for the forced rename round, used by both the normal
  // follow-up settle and the abort path (agent_settled). Finds the forced trio
  // and either physically removes the block (preferred) or returns the
  // context_edit masks to apply. Applies the harvested name and sets
  // hasRenamed as a side effect. Returns null when there is no trio to clean
  // up (nothing to do), otherwise the mask entries (empty when physical
  // removal succeeded).
  const cleanupForcedRound = async (
    sm: any,
  ): Promise<Array<{ type: "context_edit"; targetId: string; replacement: null }> | null> => {
    const sessionFile = sm?.getSessionFile?.();
    if (!sessionFile) return null;
    const trio = await findForcedTrio(sessionFile);
    if (!trio.injectedId) return null;

    const settings = loadSettings();
    if (settings.autorename.removeEntries && tryPhysicalRemoval(sm, trio)) {
      if (trio.harvestedName) state.hasRenamed = true;
      return [];
    }

    // Fallback: apply the harvested name and mask the artifacts.
    if (trio.harvestedName) {
      pi.setSessionName(trio.harvestedName);
      state.hasRenamed = true;
    }
    const edits: Array<{ type: "context_edit"; targetId: string; replacement: null }> = [];
    if (trio.injectedId) edits.push({ type: "context_edit", targetId: trio.injectedId, replacement: null });
    if (trio.assistantId) edits.push({ type: "context_edit", targetId: trio.assistantId, replacement: null });
    if (trio.toolResultId) edits.push({ type: "context_edit", targetId: trio.toolResultId, replacement: null });
    return edits;
  };

  // Apply a set of context_edit masks. In the follow-up settle these go through
  // the boundary result; on the abort path they are appended directly via the
  // session manager (each call is guarded, since a target may be missing or
  // off-branch when the rename round was aborted mid-flight).
  const applyMasks = (sm: any, edits: Array<{ targetId: string; replacement: null }>) => {
    for (const e of edits) {
      try {
        sm.appendContextEdit(e.targetId, e.replacement);
      } catch {
        // Target gone or off-branch (aborted mid-flight); leave it masked-less
        // rather than failing the whole cleanup.
      }
    }
  };

  pi.on("agent_before_settle", async (event, ctx) => {
    const settings = loadSettings();
    const refreshTurns = settings.autorename.refreshTurns;

    // --- Follow-up settle: harvest + remove (or mask) ---
    if (state.pendingRename) {
      state.pendingRename = false;
      const sm = ctx.sessionManager as any;
      const edits = await cleanupForcedRound(sm);
      // Notify only when a new name was actually applied this round
      // (the settle boundary that ran the rename round).
      if (state.hasRenamed) notify(ctx, "Auto-rename: session renamed.");
      if (edits === null) return { entries: event.entries };
      if (edits.length === 0) return { entries: event.entries }; // physical removal
      return { entries: [...event.entries, ...edits] };
    }

    // --- Decide whether to force a rename ---
    // Rename follow-up settles do not count as boundaries.
    state.boundaries++;

    // Paused: block new rename rounds. (An in-flight rename is handled above,
    // before this point, so it still completes.)
    if (state.paused) return;

    // Two independent triggers:
    // - After the first settled turn (once), if enabled.
    // - Every `refreshTurns` settled turns (0 = no periodic re-rename).
    const onFirstTurn =
      state.boundaries === 1 &&
      settings.autorename.runAfterFirstTurn &&
      !state.hasRenamed;
    const periodic = refreshTurns >= 1 && state.boundaries % refreshTurns === 0;
    if (!onFirstTurn && !periodic) return;

    // Build the injection message
    const content = buildRenameInstruction(
      pi.getSessionName(),
      settings.autorename.instructionPrefix,
    );

    state.pendingRename = true;

    return {
      entries: [
        ...event.entries,
        {
          type: "custom_message" as const,
          customType: RENAME_CUSTOM_TYPE,
          content,
          display: false,
        },
      ],
      continue: true,
    };
  });

  // Re-send messages held during the rename round. agent_settled fires in the
  // run's finally block (after it fully settles), so the agent is idle and
  // this starts a fresh run rather than re-entering the settle boundary. Also
  // resets pendingRename if the run was aborted before the follow-up settle
  // ran (which would otherwise leave it stuck true and hold messages forever).
  pi.on("agent_settled", async (_event, ctx) => {
    // If a rename was still pending here, the run was aborted before the
    // follow-up settle ran (which would have done the cleanup). Clean up the
    // forced round NOW — this handler is awaited before the deferred
    // re-injected messages run — so the LLM that processes the user's message
    // never sees the rename context.
    if (state.pendingRename) {
      state.pendingRename = false;
      const sm = ctx.sessionManager as any;
      const edits = await cleanupForcedRound(sm);
      if (edits && edits.length > 0) applyMasks(sm, edits);
    }
    if (state.held.length > 0) {
      const held = state.held;
      state.held = [];
      for (const h of held) {
        const content =
          h.images && h.images.length > 0
            ? [{ type: "text" as const, text: h.text }, ...(h.images as any[])]
            : h.text;
        pi.sendUserMessage(content);
      }
    }
    syncStatus(ctx);
  });
}
