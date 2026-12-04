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
 * The pill is refreshed at the start of every real user turn, so a file created
 * during the session shows without waiting for an injection.
 *
 * `/nudge status` reports the state in force as a widget above the editor:
 * whether it runs, which files supply the rules, when the next injection comes,
 * and which file to create to override this directory. That hint lives there
 * permanently, so the injection notice only needs to carry it once. A
 * notification is not used for the report, because a notification holds one
 * line and the newest call replaces the line before it. If the widget surface
 * is missing, the state line alone is sent as a notification.
 *
 * Config: `nudge` block in pi-context-plugin-config.json (everyNModelTurns,
 * runOnFirstMessage, overrideCWDRulesFile, rulesFile, rulesFallback). The nudge is
 * active by default; `/nudge` pauses/resumes it per session (persisted via a
 * CustomEntry flag, mirroring the auto-rename toggle).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadSettings, type NudgeSettings } from "../settings";
import { buildRulesReminder } from "../prompts.js";
import {
  clearPill,
  clearReport,
  notify,
  setPill,
  showReport,
  type UICtx,
} from "../status.js";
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
  rulesSources,
  rulesWarnings,
} from "./rules.js";

export function registerRulesNudge(pi: ExtensionAPI): void {
  // One key for the footer pill and the report above the editor. Pi keeps
  // separate namespaces for each surface.
  const STATUS_KEY = "nudge";

  // Per-session pause flag. Active by default; restored from the persisted
  // CustomEntry in session_start (below).
  const state = { paused: false };

  // Reflect state in the footer/status bar: "off" while paused, the active
  // override filename when one is in effect, else cleared.
  const syncStatus = (ctx: UICtx) => {
    if (state.paused) {
      setPill(ctx, STATUS_KEY, "off", "nudge: off");
      return;
    }
    const overrideFile = findOverrideRulesFile(
      loadSettings().nudge.overrideCWDRulesFile,
      ctx.cwd,
    );
    if (overrideFile) setPill(ctx, STATUS_KEY, "busy", `nudge: ${overrideFile}`);
    else clearPill(ctx, STATUS_KEY);
  };

  // Toggle (or set) the per-session pause flag. Persists via appendEntry so it
  // survives reloads and session switches. Returns the new state.
  const setNudgePaused = (next: boolean): boolean => {
    state.paused = next;
    pi.appendEntry(NUDGE_PAUSED_CUSTOM_TYPE, { paused: next });
    return next;
  };

  // The countdown the report shows, from the same counters that schedule the
  // injection. Once the count reaches the limit, the next real prompt injects,
  // so the report says `Next injection: now.` instead of a negative wait.
  const nextInjectionLine = (entries: any[], settings: NudgeSettings): string => {
    if (
      settings.runOnFirstMessage &&
      countNudgeMessages(entries) === 0 &&
      countUserTurns(entries) <= 1
    ) {
      return "Next injection: on the first message.";
    }
    const remaining = settings.everyNModelTurns - countModelTurnsSinceNudge(entries);
    if (remaining <= 0) return "Next injection: now.";
    return `Next injection: in ${remaining} model turns.`;
  };

  // Report the state in force: whether it runs, which files supply the rules,
  // when the next injection comes, and how to override this directory. A
  // notification holds one line and the newest call replaces the one before it,
  // so the report goes to the widget above the editor, where each line keeps
  // its place. When that surface is missing, the first line alone is sent as a
  // notification, because that is the part that must not be lost.
  const reportStatus = (ctx: UICtx): void => {
    const lines: string[] = [];
    if (state.paused) {
      lines.push("Rules nudge: paused.", "Nothing is injected in this session.");
    } else {
      const settings = loadSettings().nudge;
      const resolved = resolveRules(
        settings.overrideCWDRulesFile,
        settings.rulesFile,
        settings.rulesFallback,
        ctx.cwd,
      );
      const sources = rulesSources(resolved);
      const from = sources.length ? sources.join(" + ") : "nothing (no rules configured)";
      lines.push(`Rules nudge: active. Rules from ${from}.`);

      const entries = contextEntries(ctx);
      if (entries) lines.push(nextInjectionLine(entries, settings));

      const warnings = rulesWarnings(resolved);
      if (warnings) lines.push(`Warning: ${warnings}`);

      // The override hint lives here permanently, so the injection notice only
      // needs to carry it once.
      if (!resolved.usedOverride) {
        lines.push(
          settings.overrideCWDRulesFile
            ? `No ${settings.overrideCWDRulesFile} here. Create one to override this directory (${GLOBAL_RULES_PLACEHOLDER} inside keeps the global rules).`
            : "Project override is off (nudge.overrideCWDRulesFile is empty).",
        );
      }
    }

    if (!showReport(ctx, STATUS_KEY, lines)) notify(ctx, lines[0], "info");
  };

  // Restore the persisted pause flag for this session (survives reload/switch).
  pi.on("session_start", (_event, ctx) => {
    // A new session starts with no report on screen.
    clearReport(ctx, STATUS_KEY);
    state.paused = readNudgePausedFlag(ctx.sessionManager);
    syncStatus(ctx);
  });

  // Per-session rules-nudge toggle. No arg = toggle; on/off/status = explicit.
  pi.registerCommand("nudge", {
    description:
      "Toggle rules nudge for this session. on/off pause or resume, status " +
      "shows the active rules file and the next injection.",
    handler: async (args, ctx) => {
      const arg = (args ?? "").trim().toLowerCase();
      let next: boolean;
      if (arg === "on") next = false;
      else if (arg === "off") next = true;
      else if (arg === "status" || arg === "state") {
        reportStatus(ctx);
        return;
      } else {
        next = !state.paused;
      }
      setNudgePaused(next);
      syncStatus(ctx);
      // A report from before the toggle would now be wrong, and it is cheaper
      // to remove it than to guess whether the user wanted it open.
      clearReport(ctx, STATUS_KEY);
      notify(
        ctx,
        next ? "Rules nudge paused." : "Rules nudge resumed.",
        "info",
      );
    },
  });

  pi.on("before_agent_start", (event, ctx) => {
    // Only real user turns; skip runs started by custom messages (e.g.
    // the auto-rename forced round).
    if (event.messageType !== "user") return;

    // Refresh the pill before anything else. A NUDGE.md created during the
    // session then shows on the next prompt, not only on the next injection.
    syncStatus(ctx);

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
