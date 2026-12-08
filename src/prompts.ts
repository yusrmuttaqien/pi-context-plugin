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
 * the model does not treat it as a user message to reply to. It asks for one plain
 * umbrella title, a noun phrase with no colon and no label, and when a name already
 * exists it hands that name to the model to keep or rewrite rather than invent from
 * scratch.
 */
export function buildRenameInstruction(currentName: string | undefined): string {
	const current = currentName
		? `Current name: "${currentName}". This is the previous title. Keep it when it still covers the work, rewrite it when the work has moved. Drop any label in front of it and keep the rest.\n`
		: "";

	return (
		`[Session auto-naming — automated system directive, not a user request. Do not reply to it as if it were a user message.]\n` +
		`Update the session name to reflect the current work.\n` +
		`Write the name as one plain title, a noun phrase with no colon and no label in front of it. The title names the work as a whole, the umbrella that covers every task in this conversation. When the conversation moves to a new task, rewrite the title to cover the new work.\n` +
		`Keep the whole title under 80 characters. Put a real topic in the title, never the word "context".\n` +
		`${current}` +
		`Reason briefly, then reply with ONLY this JSON object — no prose, no code fence, nothing after it:\n` +
		`{"name": "<the new title, no quotes, no label prefix>"}`
	);
}
