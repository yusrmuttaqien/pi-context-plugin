/**
 * Rules nudge: re-injection of standing rules.
 *
 * Rules stated in the leading system prompt fall out of the model's
 * attention as tool output accumulates over a long conversation. This
 * module re-states them at the start of the first user turn and once
 * enough model requests have accumulated across the session:
 *
 * - `before_agent_start` fires once per run, after input handling. The handler
 *   returns a hidden `custom_message` with the rules text when the current user
 *   turn is the first turn (if `nudge.runOnFirstMessage` is on) or when N or
 *   more model turns have run since the last injected rules message; both
 *   counters live in entries.ts. A model turn is one assistant response, so
 *   parallel tool calls count once, and the count carries across user turns:
 *   with `everyNModelTurns: 10` one heavy prompt that takes ten model requests
 *   schedules the next injection on the following prompt. The injected rules
 *   message is itself the marker, so the counter lives in the session file and
 *   survives reload and resume. Both rules are skipped while the nudge is paused
 *   for the session.
 * - The message rides in the SAME run as the user's real prompt: the
 *   model reads it as standing context and responds once, to the real
 *   prompt. It never gets its own response turn.
 * - `display: false` hides it from the TUI. The entry persists in the
 *   session file and participates in compaction like any other message.
 *   When a compaction drops it, the count restarts over the retained range,
 *   so the nudge stays quiet until another N model turns build up.
 *
 * Rules text resolution lives in rules.ts, in two layers, both read at
 * injection time:
 * 1. `nudge.overrideCWDRulesFile` (default `NUDGE.md`), looked up in the
 *    current working directory. Writing `@global-rules@` inside that file pulls
 *    in the global rules at that spot, so a project can add to them.
 * 2. `nudge.rulesFile`, then `nudge.rulesFallback`.
 * Both paths must end in `.md`, and an ignored value is reported instead of
 * dropped silently. The injection notice names every file that supplied text,
 * and the status pill shows `nudge: <filename>` while an override is in effect.
 * On the first injection of a session the notice also says which file to create
 * to override the rules for the current directory.
 *
 * Config: `nudge` block in pi-context-plugin-config.json (everyNModelTurns,
 * runOnFirstMessage, overrideCWDRulesFile, rulesFile, rulesFallback). The nudge is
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
  countModelTurnsSinceNudge,
  countNudgeMessages,
  countUserTurns,
  readNudgePausedFlag,
} from "./entries.js";
import {
  GLOBAL_RULES_PLACEHOLDER,
  findOverrideRulesFile,
  resolveRules,
  rulesNotice,
} from "./rules.js";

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
    const overrideFile = findOverrideRulesFile(
      loadSettings().nudge.overrideCWDRulesFile,
      ctx.cwd,
    );
    if (overrideFile) setPill(ctx, "nudge", "busy", `nudge: ${overrideFile}`);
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

    // First-message rule uses the user turn number, including the prompt that
    // started this run. The periodic rule uses model turns accumulated since the
    // last injected rules message, which is why it carries across user turns.
    const onFirstMessage = countUserTurns(entries) === 1 && settings.runOnFirstMessage;
    const modelTurns = countModelTurnsSinceNudge(entries);
    const onSchedule = settings.everyNModelTurns >= 1 && modelTurns >= settings.everyNModelTurns;
    if (!onFirstMessage && !onSchedule) return;

    const resolved = resolveRules(
      settings.overrideCWDRulesFile,
      settings.rulesFile,
      settings.rulesFallback,
      ctx.cwd,
    );

    // A config value that had to be ignored gets a notice even when nothing was
    // injected, because it would otherwise look like the feature stopped working.
    if (!resolved.rules) {
      if (resolved.warnings.length) {
        notify(ctx, `Rules nudge: ${rulesNotice(resolved)}`, "warning");
      }
      return;
    }

    // The hint about a project override is shown once per session, and never
    // while an override is already supplying the rules.
    const hint =
      settings.overrideCWDRulesFile &&
      !resolved.usedOverride &&
      countNudgeMessages(entries) === 0
        ? ` Create ${settings.overrideCWDRulesFile} here to override (${GLOBAL_RULES_PLACEHOLDER} inside keeps these rules).`
        : "";

    notify(ctx, `Rules nudge: ${rulesNotice(resolved)}${hint}`);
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
