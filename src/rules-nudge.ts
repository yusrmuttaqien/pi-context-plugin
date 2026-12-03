/**
 * Rules nudge: re-injection of standing rules.
 *
 * Rules stated in the leading system prompt fall out of the model's
 * attention as tool output accumulates over a long conversation. This
 * module re-states them at the start of the first user turn and/or at
 * the start of every Nth user turn:
 *
 * - `before_agent_start` fires once per run, after input handling. When
 *   the current user turn (compaction-aware) is the first turn (if
 *   `nudge.runOnFirstMessage` is on) or a multiple of N, the handler
 *   returns a hidden `custom_message` with the rules text. So with
 *   `everyNTurns: 5` the injections land on user turns 1, 5, 10, 15, ...
 *   Both are skipped while the nudge is paused for the session.
 * - The message rides in the SAME run as the user's real prompt: the
 *   model reads it as standing context and responds once, to the real
 *   prompt. It never gets its own response turn.
 * - `display: false` hides it from the TUI. The entry persists in the
 *   session file and participates in compaction like any other message;
 *   once compacted away, the next scheduled turn simply re-injects.
 *
 * Rules text resolution (precedence order): `nudge.overrideRulesFile` (looked up
 * in the current working directory — a project-local override, read at
 * injection time) > `nudge.rulesFile` (fixed path) > `nudge.rulesFallback`
 * (inline text). The injection notice names the file the rules came from, and
 * the status pill shows `nudge: <filename>` while an override is in effect.
 *
 * Config: `nudge` block in pi-context-plugin-config.json (everyNTurns,
 * runOnFirstMessage, overrideRulesFile, rulesFile, rulesFallback). The nudge is
 * active by default; `/nudge` pauses/resumes it per session (persisted via a
 * CustomEntry flag, mirroring the auto-rename toggle).
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadSettings } from "./settings.js";
import { buildRulesReminder } from "./prompts.js";
import { clearPill, notify, setPill, type UICtx } from "./status.js";

const NUDGE_CUSTOM_TYPE = "rules-nudge";
/**
 * CustomEntry type used to persist the per-session paused flag. A CustomEntry
 * does NOT participate in LLM context (unlike custom_message), so it is an
 * invisible per-session state marker. The latest entry of this type wins.
 */
const NUDGE_PAUSED_CUSTOM_TYPE = "rules-nudge-paused";

/** Expand a leading `~` to the home directory. */
function expandPath(p: string): string {
  return p.startsWith("~") ? p.replace(/^~/, homedir()) : p;
}

/** Where the resolved rules text came from. */
type RulesSource = "override" | "file" | "fallback";

interface ResolvedRules {
  rules: string;
  source: RulesSource;
  /** The override filename, when source is "override" (else null). */
  fileName: string | null;
}

/**
 * Display path for the resolved rules, shown in the injection notice. Home is
 * collapsed back to `~` so a configured path reads as the user wrote it.
 */
function rulesSourceLabel(resolved: ResolvedRules, cwd: string, configuredRulesFile: string): string {
  if (resolved.source === "override") return resolve(cwd, resolved.fileName ?? "");
  if (resolved.source === "file") {
    const home = homedir();
    return configuredRulesFile.startsWith(home)
      ? "~" + configuredRulesFile.slice(home.length)
      : configuredRulesFile;
  }
  return "inline rulesFallback";
}

/**
 * Return the override filename if `<cwd>/<overrideRulesFile>` exists and has
 * non-empty content (i.e. would be used as the rules), else null.
 */
function findOverrideRulesFile(overrideRulesFile: string, cwd: string): string | null {
  if (!overrideRulesFile) return null;
  try {
    const text = readFileSync(resolve(cwd, overrideRulesFile), "utf8").trim();
    return text ? overrideRulesFile : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the rules text for this injection, in precedence order:
 * 1. `overrideRulesFile` — looked up in the current working directory (a
 *    project-local override; highest precedence).
 * 2. `rulesFile` — a fixed path (a leading `~` expands to home).
 * 3. `fallback` — inline rules text.
 * Returns empty `rules` when nothing is available (caller skips silently).
 */
function resolveRules(
  overrideRulesFile: string,
  rulesFile: string,
  fallback: string,
  cwd: string,
): ResolvedRules {
  const ov = findOverrideRulesFile(overrideRulesFile, cwd);
  if (ov) {
    const text = readFileSync(resolve(cwd, ov), "utf8").trim();
    if (text) return { rules: text, source: "override", fileName: ov };
  }
  if (rulesFile) {
    try {
      const text = readFileSync(expandPath(rulesFile), "utf8").trim();
      if (text) return { rules: text, source: "file", fileName: null };
    } catch {
      // Unreadable/missing: fall through to the inline fallback.
    }
  }
  return { rules: fallback.trim(), source: "fallback", fileName: null };
}

/** True for a stored user message entry. */
function isUserMessageEntry(e: any): boolean {
  return e?.type === "message" && e.message?.role === "user";
}

/**
 * Return the CURRENT user turn number (1-based, compaction-aware), counting the
 * turn that is starting this run.
 *
 * Pi has not appended the running prompt when before_agent_start fires, so the
 * raw count of user entries on the branch is one short of the turn number: it is
 * 0 on the first prompt. Read as a turn number, that raw count moves the periodic
 * injection from turns N, 2N, ... to N+1, 2N+1, ... (turn 1 comes from `0 % N`
 * instead of from `runOnFirstMessage`), and `turns === 1` then fires on turn 2.
 * Verified against session files with `everyNTurns: 5`, which injected after user
 * turns 1, 2 and 6.
 *
 * The +1 is skipped when the tail of the branch is already a user message, which
 * is what a Pi build that appends the prompt before the hook would look like. The
 * one case that still reads one turn low is a prompt that follows an aborted run
 * with no assistant output, where the tail is the previous turn's user message.
 *
 * After compaction the count restarts from the retained range, so the cycle
 * continues from the reduced branch. Returns null when the API is unavailable
 * (skip).
 */
function countUserTurns(ctx: { sessionManager?: unknown }): number | null {
  const sm = ctx.sessionManager as any;
  const entries = sm?.buildContextEntries?.();
  if (!Array.isArray(entries)) return null;
  const counted = entries.filter(isUserMessageEntry).length;
  const promptAlreadyStored = isUserMessageEntry(entries[entries.length - 1]);
  return counted + (promptAlreadyStored ? 0 : 1);
}

/**
 * Read the latest persisted pause flag from the session file. The most recent
 * CustomEntry of NUDGE_PAUSED_CUSTOM_TYPE wins. Returns false (not paused) when
 * there is none, so a fresh session starts active.
 */
function readNudgePausedFlag(sm: any): boolean {
  const entries = sm?.getEntries?.();
  if (!Array.isArray(entries)) return false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === "custom" && e.customType === NUDGE_PAUSED_CUSTOM_TYPE) {
      return e.data?.paused === true;
    }
  }
  return false;
}

export function registerRulesNudge(pi: ExtensionAPI): void {
  // Per-session pause flag. Active by default; restored from the persisted
  // CustomEntry in session_start (below).
  const state = { paused: false };

  // Reflect state in the footer/status bar: "off" while paused, the active
  // override filename when one is in effect, else cleared.
  const syncStatus = (ctx: UICtx) => {
    if (state.paused) {
      setPill(ctx, "nudge", "off", "nudge: off");
      return;
    }
    const overrideRulesFile = findOverrideRulesFile(
      loadSettings().nudge.overrideRulesFile,
      ctx.cwd,
    );
    if (overrideRulesFile) setPill(ctx, "nudge", "busy", `nudge: ${overrideRulesFile}`);
    else clearPill(ctx, "nudge");
  };

  // Toggle (or set) the per-session pause flag. Persists via appendEntry so it
  // survives reloads and session switches. Returns the new state.
  const setNudgePaused = (next: boolean): boolean => {
    state.paused = next;
    pi.appendEntry(NUDGE_PAUSED_CUSTOM_TYPE, { paused: next });
    return next;
  };

  // Restore the persisted pause flag for this session (survives reload/switch).
  pi.on("session_start", (_event, ctx) => {
    state.paused = readNudgePausedFlag(ctx.sessionManager);
    syncStatus(ctx);
  });

  // Per-session rules-nudge toggle. No arg = toggle; on/off/status = explicit.
  pi.registerCommand("nudge", {
    description:
      "Toggle rules nudge for this session (on/off/status). Pausing stops " +
      "periodic rule re-injection.",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      let next: boolean;
      if (arg === "on") next = false;
      else if (arg === "off") next = true;
      else if (arg === "status" || arg === "state") {
        ctx.ui.notify(
          state.paused ? "Rules nudge: paused." : "Rules nudge: active.",
          "info",
        );
        return;
      } else {
        next = !state.paused;
      }
      setNudgePaused(next);
      syncStatus(ctx);
      ctx.ui.notify(
        next ? "Rules nudge paused." : "Rules nudge resumed.",
        "info",
      );
    },
  });

  pi.on("before_agent_start", (event, ctx) => {
    // Only real user turns; skip runs started by custom messages (e.g.
    // the auto-rename forced round).
    if (event.messageType !== "user") return;

    // Paused: skip this turn's injection. Both the first-message and the
    // periodic re-injection are gated on this toggle.
    if (state.paused) return;

    const settings = loadSettings().nudge;

    // Current turn number, including the prompt that started this run, so the
    // two checks below select turns 1, N, 2N, 3N, ...
    const turns = countUserTurns(ctx);
    if (turns === null) return;

    const N = settings.everyNTurns;
    const onFirstMessage = turns === 1 && settings.runOnFirstMessage;
    const onSchedule = N >= 1 && turns % N === 0;
    if (!onFirstMessage && !onSchedule) return;

    const resolved = resolveRules(
      settings.overrideRulesFile,
      settings.rulesFile,
      settings.rulesFallback,
      ctx.cwd,
    );
    if (!resolved.rules) return;

    notify(
      ctx,
      `Rules nudge: applied rules from ${rulesSourceLabel(resolved, ctx.cwd, settings.rulesFile)}.`,
    );
    syncStatus(ctx);

    return {
      message: {
        customType: NUDGE_CUSTOM_TYPE,
        content: buildRulesReminder(resolved.rules, settings.preamble),
        display: false,
      },
    };
  });
}
