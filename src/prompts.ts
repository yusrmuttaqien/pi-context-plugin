/**
 * Prompt templates for pi-context-plugin.
 */

// --- Rules nudge ---

/**
 * Wrap the standing rules in the reminder preamble.
 *
 * The nudge arrives as a user-role custom message; the preamble tells the
 * model it is an automatic reminder to apply, not a request to answer.
 * An empty preamble sends the rules bare.
 */
export const DEFAULT_RULES_PREAMBLE =
	"[Automatic reminder — no reply needed; just apply these standing rules to the current task.]";

export function buildRulesReminder(rules: string, preamble: string): string {
	const p = preamble.trim();
	return p ? p + "\n" + rules : rules;
}

// --- Auto-rename ---

/**
 * Build the auto-rename instruction appended to the replayed request.
 *
 * This runs out-of-band: the whole conversation is already in front of the model
 * (it is the captured request's prefix), so only this instruction is new input — a
 * prefix-cache hit. The model has no tool to call here, so it is told to answer with
 * ONLY the name, on one line; the leading line frames it as an automated directive so
 * the model does not treat it as a user message to reply to. It enforces a
 * "context: latest action" name format and, when a name already exists, hands it to
 * the model to refine rather than invent from scratch.
 */
export function buildRenameInstruction(currentName: string | undefined): string {
	const current = currentName
		? `Current name: "${currentName}". If it still fits the current work, keep that same name; otherwise refine it to the current state.\n`
		: "";

	return (
		`[Session auto-naming — automated system directive, not a user request. Do not reply to it as if it were a user message.]\n` +
		`Update the session name to reflect the current work.\n` +
		`Use the format "context: latest action": the overall topic, then what is being worked on right now. If the topic has shifted, use the new topic, not the original.\n` +
		`${current}` +
		`Reason briefly, then reply with ONLY this JSON object — no prose, no code fence, nothing after it:\n` +
		`{"name": "<the new name, 5-10 words, no quotes>"}`
	);
}
