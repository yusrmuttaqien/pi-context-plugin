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
 *   Both are skipped while the nudge is paused for the session. The counting
 *   itself lives in entries.ts.
 * - The message rides in the SAME run as the user's real prompt: the
 *   model reads it as standing context and responds once, to the real
 *   prompt. It never gets its own response turn.
 * - `display: false` hides it from the TUI. The entry persists in the
 *   session file and participates in compaction like any other message;
 *   once compacted away, the next scheduled turn simply re-injects.
 *
 * Rules text resolution lives in rules.ts (precedence order:
 * `nudge.overrideRulesFile`, looked up in the current working directory, then
 * `nudge.rulesFile`, then `nudge.rulesFallback`, all read at injection time).
 * The injection notice names the file the rules came from, and the status pill
 * shows `nudge: <filename>` while an override is in effect.
 *
 * Config: `nudge` block in pi-context-plugin-config.json (everyNTurns,
 * runOnFirstMessage, overrideRulesFile, rulesFile, rulesFallback). The nudge is
 * active by default; `/nudge` pauses/resumes it per session (persisted via a
 * CustomEntry flag, mirroring the auto-rename toggle).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadSettings } from "../settings.js";
import { buildRulesReminder } from "../prompts.js";
import { clearPill, notify, setPill, type UICtx } from "../status.js";
import {
  NUDGE_CUSTOM_TYPE,
  NUDGE_PAUSED_CUSTOM_TYPE,
  contextEntries,
  countUserTurns,
  readNudgePausedFlag,
} from "./entries.js";
import { findOverrideRulesFile, resolveRules, rulesSourceLabel } from "./rules.js";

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

    const entries = contextEntries(ctx);
    if (entries === null) return;

    const settings = loadSettings().nudge;

    // Current turn number, including the prompt that started this run, so the
    // two checks below select turns 1, N, 2N, 3N, ...
    const turns = countUserTurns(entries);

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
