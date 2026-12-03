/**
 * Session-entry analysis for the rules nudge.
 *
 * A leaf module: it reads the entry list pi exposes and counts things in it. It
 * imports nothing of its own, so `npm test` runs `test/entries.test.ts` against
 * it directly with pi absent. Keep it that way.
 */

/** custom_message type of an injected rules message. Also the marker for the last nudge. */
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
 * True for a stored assistant message entry. One such entry is one model turn:
 * a request and the tool calls in its response share the entry, so parallel
 * tool calls still count as one turn.
 */
export function isAssistantMessageEntry(e: any): boolean {
  return e?.type === "message" && e.message?.role === "assistant";
}

/** True for an injected rules message, which marks the last nudge. */
export function isNudgeMessageEntry(e: any): boolean {
  return e?.type === "custom_message" && e.customType === NUDGE_CUSTOM_TYPE;
}

/**
 * The active, compaction-aware session entry list, or null when the API is
 * unavailable. Both counters below read this list, so they always agree.
 */
export function contextEntries(ctx: { sessionManager?: unknown }): any[] | null {
  const entries = (ctx.sessionManager as any)?.buildContextEntries?.();
  return Array.isArray(entries) ? entries : null;
}

/**
 * Model turns since the last injected rules message. The injected message is the
 * marker, so injecting resets this count without any stored state.
 *
 * When no marker is on the branch (a new session, or a compaction that dropped
 * it), the count runs over the retained range, so the nudge waits for another
 * full N turns rather than firing on the first prompt after compaction.
 */
export function countModelTurnsSinceNudge(entries: any[]): number {
  let last = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (isNudgeMessageEntry(entries[i])) {
      last = i;
      break;
    }
  }
  let turns = 0;
  for (let i = last + 1; i < entries.length; i++) {
    if (isAssistantMessageEntry(entries[i])) turns++;
  }
  return turns;
}

/**
 * How many rules messages have already been injected on this branch. Zero means
 * the run that is starting would be the first, which is when the notice may add
 * its one-time hint.
 */
export function countNudgeMessages(entries: any[]): number {
  return entries.filter(isNudgeMessageEntry).length;
}

/**
 * Return the CURRENT user turn number (1-based, compaction-aware), counting the
 * turn that is starting this run. Used only for the first-message rule.
 *
 * Pi has not appended the running prompt when before_agent_start fires, so the
 * raw count of user entries on the branch is one short of the turn number: it is
 * 0 on the first prompt, which is exactly what `countUserTurns([]) === 1` must
 * select.
 *
 * The +1 is skipped when the tail of the branch is already a user message, which
 * is what a Pi build that appends the prompt before the hook would look like. The
 * one case that still reads one turn low is a prompt that follows an aborted run
 * with no assistant output, where the tail is the previous turn's user message.
 *
 * After compaction the count restarts from the retained range.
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
