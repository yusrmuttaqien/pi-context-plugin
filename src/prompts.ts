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
 * Build the injected auto-rename instruction.
 *
 * The model's live context (the whole conversation) is already in front of
 * this; only this instruction is new input, so the call is a prefix-cache hit.
 *
 * It arrives as a user-role custom message (the settle boundary cannot emit a
 * system message), so the leading line frames it as an automated system
 * directive rather than a request to answer — otherwise the model second-guesses
 * it in its thinking. It enforces a "context: latest action" name format and,
 * when a name already exists, hands it to the model to refine rather than
 * invent from scratch.
 */
export function buildRenameInstruction(
	currentName: string | undefined,
	prefix: string,
): string {
	const current = currentName
		? `Current name: "${currentName}". If it still fits the current work, pass that same name back; otherwise refine it to the current state.\n`
		: "";

	return (
		`${prefix ? prefix + "\n" : ""}` +
		`[Session auto-naming — automated system directive, not a user request. Apply it; do not reply to it or comment on it.]\n` +
		`Update the session name to reflect the current work.\n` +
		`Use the format "context: latest action": the overall topic, then what is being worked on right now. If the topic has shifted, use the new topic, not the original.\n` +
		`${current}` +
		`You must call set_session_name exactly once, with a concise name (5-10 words, no quotes). Always call it, even if the name already fits (pass the same name back). Do not reply with any text, and do not call any other tool.`
	);
}
