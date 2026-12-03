/**
 * Session-entry analysis for the rules nudge.
 *
 * A leaf module: it reads the entry list pi exposes and counts things in it. It
 * imports nothing of its own, so `npm test` runs `test/entries.test.ts` against
 * it directly with pi absent. Keep it that way.
 */

/** custom_message type of an injected rules message. */
export const NUDGE_CUSTOM_TYPE = "rules-nudge";

/**
 * CustomEntry type used to persist the per-session paused flag. A CustomEntry
 * does NOT participate in LLM context (unlike custom_message), so it is an
 * invisible per-session state marker. The latest entry of this type wins.
 */
export const NUDGE_PAUSED_CUSTOM_TYPE = "rules-nudge-paused";

/** True for a stored user message entry. */
export function isUserMessageEntry(e: any): boolean {
  return e?.type === "message" && e.message?.role === "user";
}

/**
 * The active, compaction-aware session entry list, or null when the API is
 * unavailable. The counter below reads this list.
 */
export function contextEntries(ctx: { sessionManager?: unknown }): any[] | null {
  const entries = (ctx.sessionManager as any)?.buildContextEntries?.();
  return Array.isArray(entries) ? entries : null;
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
 * turns 1, 2 and 6. `test/entries.test.ts` now pins this behaviour down.
 *
 * The +1 is skipped when the tail of the branch is already a user message, which
 * is what a Pi build that appends the prompt before the hook would look like. The
 * one case that still reads one turn low is a prompt that follows an aborted run
 * with no assistant output, where the tail is the previous turn's user message.
 *
 * After compaction the count restarts from the retained range, so the cycle
 * continues from the reduced branch.
 */
export function countUserTurns(entries: any[]): number {
  const counted = entries.filter(isUserMessageEntry).length;
  const promptAlreadyStored = isUserMessageEntry(entries[entries.length - 1]);
  return counted + (promptAlreadyStored ? 0 : 1);
}

/**
 * Read the latest persisted pause flag from the session file. The most recent
 * CustomEntry of NUDGE_PAUSED_CUSTOM_TYPE wins. Returns false (not paused) when
 * there is none, so a fresh session starts active.
 */
export function readNudgePausedFlag(sm: any): boolean {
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
