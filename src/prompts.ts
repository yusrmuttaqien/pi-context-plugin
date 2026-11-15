/**
 * Prompt templates for pi-context-plugin.
 */

// --- Auto-rename ---

/**
 * Build the injected auto-rename instruction.
 *
 * The model's live context (the whole conversation) is already in front of
 * this; only this instruction is new input, so the call is a prefix-cache hit.
 * It enforces a "context: latest action" name format and, when a name already
 * exists, hands it to the model to refine rather than invent from scratch.
 */
export function buildRenameInstruction(
	currentName: string | undefined,
	prefix: string,
): string {
	const current = currentName
		? `Current name: "${currentName}". Refine it to the current state; keep it if it still fits.\n`
		: "";

	return (
		`${prefix ? prefix + "\n" : ""}` +
		`Update the session name to reflect the current work.\n` +
		`Use the format "context: latest action": the overall topic, then what is being worked on right now. If the topic has shifted, use the new topic, not the original.\n` +
		`${current}` +
		`Call set_session_name with a concise name (5-10 words, no quotes). Do not reply with any text; just call the tool.`
	);
}
