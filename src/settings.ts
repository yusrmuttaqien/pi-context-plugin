/**
 * Extension settings.
 *
 * A JSON file in pi's agent dir (env-var path override), scaffoldSettings()
 * to create/fill the file, and loadSettings() merging with defaults.
 *
 * The config is namespaced by feature:
 *   {
 *     "autorename": { instructionPrefix, runAfterFirstTurn, refreshTurns, removeEntries },
 *     "nudge": { everyNTurns, runOnFirstMessage, preamble, overrideRulesFile, rulesFallback, rulesFile }
 *   }
 *
 * loadSettings() and scaffoldSettings() transparently migrate the old flat
 * format (autonameSystemPromptPrefix, autonameRefreshTurns) and the old
 * `autoname` block (now `autorename`), and drop the removed compaction block
 * (compactionSystemPromptPrefix, compactionMaxTokens, recallKeyBudget,
 * compactionTargetWords, tokensPerWord, padding).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_RULES_PREAMBLE } from "./prompts.js";

export const SETTINGS_PATH_DEFAULT = join(getAgentDir(), "pi-context-plugin-config.json");
const settingsPath = (): string =>
	process.env.PI_CONTEXT_PLUGIN_CONFIG_PATH ?? SETTINGS_PATH_DEFAULT;
/** Backwards-compat export. Resolves at access time, not import time. */
export const SETTINGS_PATH = settingsPath();

export interface AutorenameSettings {
	/**
	 * Prepended to the injected auto-rename instruction (not the system
	 * prompt). Use it to add a directive or codeword to the forced rename
	 * round, e.g. a thinking-level hint. Empty string = no injection
	 * (default).
	 */
	instructionPrefix: string;
	/**
	 * Rename after the first settled turn, in addition to the periodic
	 * `refreshTurns` schedule. Default: true.
	 */
	runAfterFirstTurn: boolean;
	/**
	 * Re-evaluate the session title every N settled turns.
	 * 0 = no periodic re-rename (only the first-turn rename, if enabled).
	 */
	refreshTurns: number;
	/**
	 * Physically remove the forced rename entries from the session file at
	 * the follow-up settle (preferred — they vanish from the TUI and model
	 * context entirely). When the block can't be safely removed, falls back
	 * to context_edit masking. Default: true.
	 */
	removeEntries: boolean;
}

export interface NudgeSettings {
	/**
	 * Re-inject the rules at the start of every Nth user turn. Default: 10.
	 * 0 (or a negative value) disables the periodic re-injection.
	 */
	everyNTurns: number;
	/**
	 * Also inject the rules on the very first user message of the session.
	 * Useful when the rules are not already in the system prompt (e.g. not
	 * added via an append-system-prompt), so they apply from the start
	 * instead of waiting for the first periodic turn. Default: true.
	 */
	runOnFirstMessage: boolean;
	/**
	 * Preamble prepended to the rules in the injected message. Tells the
	 * model the text is an automatic reminder to apply, not a request to
	 * answer. Empty string = send the rules bare. Default: the built-in
	 * reminder preamble.
	 */
	preamble: string;
	/**
	 * Project-local rules override. If a file with this name exists in the
	 * current working directory and is non-empty, it is used as the rules in
	 * preference to rulesFile and rulesFallback. Looked up at injection time,
	 * so a new file is picked up without a reload. While one is in effect the
	 * status pill shows `nudge: <filename>`. Empty = disabled. Default: "".
	 */
	overrideRulesFile: string;
	/**
	 * Inline rules text (FALLBACK). Used only when overrideRulesFile and rulesFile
	 * are empty, missing, or unreadable.
	 */
	rulesFallback: string;
	/**
	 * Path to a file with the rules text (PRIMARY — takes precedence over
	 * rulesFallback). Read at injection time (a leading `~` expands to the
	 * home directory), so edits apply without a reload.
	 */
	rulesFile: string;
}

export interface ContextPluginSettings {
	autorename: AutorenameSettings;
	nudge: NudgeSettings;
}

export const DEFAULT_SETTINGS: ContextPluginSettings = {
	autorename: {
		instructionPrefix: "",
		runAfterFirstTurn: true,
		refreshTurns: 5,
		removeEntries: true,
	},
	nudge: {
		everyNTurns: 10,
		runOnFirstMessage: true,
		preamble: DEFAULT_RULES_PREAMBLE,
		overrideRulesFile: "",
		rulesFallback: "",
		rulesFile: "",
	},
};

const readJson = (path: string): Record<string, unknown> | null => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
};

/** Coerce to string, failing closed to `fallback`. */
const coerceString = (v: unknown, fallback: string): string =>
	typeof v === "string" ? v : fallback;

/** Coerce to a non-negative integer, failing closed to `fallback`. */
const coerceNonNegativeInt = (v: unknown, fallback: number): number =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : fallback;

/** Coerce to a positive integer, failing closed to `fallback`. */
const coercePositiveInt = (v: unknown, fallback: number): number =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : fallback;

/** Coerce to a boolean, failing closed to `fallback`. */
const coerceBoolean = (v: unknown, fallback: boolean): boolean =>
	typeof v === "boolean" ? v : fallback;

/** Treat a value as a plain object, or an empty object if it isn't. */
const asRecord = (v: unknown): Record<string, unknown> =>
	(typeof v === "object" && v !== null ? v : {}) as Record<string, unknown>;

/**
 * Normalize a raw config object (old flat or new nested) into the nested
 * structure, coercing each value and filling missing keys with defaults.
 * New-format values take precedence over old flat keys. The removed
 * compaction block is ignored here (dropped by scaffoldSettings()).
 */
function normalize(raw: Record<string, unknown>): ContextPluginSettings {
	const autorenameRaw = asRecord(raw.autorename ?? raw.autoname);
	const nudgeRaw = asRecord(raw.nudge);

	return {
		autorename: {
			instructionPrefix: coerceString(
				autorenameRaw.instructionPrefix,
				DEFAULT_SETTINGS.autorename.instructionPrefix,
			),
			runAfterFirstTurn: coerceBoolean(
				autorenameRaw.runAfterFirstTurn,
				DEFAULT_SETTINGS.autorename.runAfterFirstTurn,
			),
			refreshTurns: coerceNonNegativeInt(
				autorenameRaw.refreshTurns ?? raw.autonameRefreshTurns,
				DEFAULT_SETTINGS.autorename.refreshTurns,
			),
			removeEntries: coerceBoolean(
				autorenameRaw.removeEntries,
				DEFAULT_SETTINGS.autorename.removeEntries,
			),
		},
		nudge: {
			everyNTurns: coercePositiveInt(
				nudgeRaw.everyNTurns,
				DEFAULT_SETTINGS.nudge.everyNTurns,
			),
			runOnFirstMessage: coerceBoolean(
				nudgeRaw.runOnFirstMessage,
				DEFAULT_SETTINGS.nudge.runOnFirstMessage,
			),
			preamble: coerceString(
				nudgeRaw.preamble,
				DEFAULT_SETTINGS.nudge.preamble,
			),
			overrideRulesFile: coerceString(
				nudgeRaw.overrideRulesFile,
				DEFAULT_SETTINGS.nudge.overrideRulesFile,
			),
			// rulesFallback was `rules`; read the old key as a migration
			// fallback so existing configs carry over on the next scaffold.
			rulesFallback: coerceString(
				nudgeRaw.rulesFallback ?? nudgeRaw.rules,
				DEFAULT_SETTINGS.nudge.rulesFallback,
			),
			rulesFile: coerceString(nudgeRaw.rulesFile, DEFAULT_SETTINGS.nudge.rulesFile),
		},
	};
}

export function loadSettings(): ContextPluginSettings {
	const parsed = readJson(settingsPath());
	if (!parsed || typeof parsed !== "object") return normalize({});
	return normalize(parsed);
}

/**
 * Top-level keys the migration folds into the nested structure or drops.
 * The compaction keys are no longer read; they're listed so scaffoldSettings()
 * drops them from an existing config file rather than preserving them.
 */
const MIGRATED_OR_REMOVED_KEYS = new Set([
	"autoname",
	"autorename",
	"nudge",
	"compaction",
	"autonameSystemPromptPrefix",
	"autonameRefreshTurns",
	"compactionSystemPromptPrefix",
	"compactionMaxTokens",
	"recallKeyBudget",
	"compactionTargetWords",
	"tokensPerWord",
	"padding",
]);

/**
 * Ensure the config file (Pi's agent dir, or PI_CONTEXT_PLUGIN_CONFIG_PATH)
 * exists in the nested structure.
 * - File missing → create with the full default block.
 * - File exists but invalid JSON → no-op (don't clobber user file).
 * - File exists and valid → migrate old flat keys into the nested structure,
 *   drop the removed compaction block, preserve any other top-level keys, and
 *   write back (only if changed).
 */
export function scaffoldSettings(): void {
	try {
		const path = settingsPath();
		const dir = dirname(path);
		if (!existsSync(dir)) mkdirSync(dir, { recursive: true });

		if (!existsSync(path)) {
			writeFileSync(path, `${JSON.stringify(DEFAULT_SETTINGS, null, 2)}\n`);
			return;
		}

		const parsed = readJson(path);
		if (!parsed || typeof parsed !== "object") return; // don't clobber
		const raw = parsed as Record<string, unknown>;

		const next = normalize(raw) as unknown as Record<string, unknown>;

		// Old flat keys and the removed compaction block are already folded into
		// `next` (or dropped); preserve any other top-level keys the user added.
		for (const key of Object.keys(raw)) {
			if (!MIGRATED_OR_REMOVED_KEYS.has(key)) next[key] = raw[key];
		}

		const nextStr = JSON.stringify(next, null, 2);
		if (nextStr !== JSON.stringify(raw, null, 2)) {
			writeFileSync(path, `${nextStr}\n`);
		}
	} catch {
		// best-effort; never crash extension load
	}
}
