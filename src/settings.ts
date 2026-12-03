/**
 * Extension settings.
 *
 * A JSON file in pi's agent dir (env-var path override), scaffoldSettings()
 * to create/fill the file, and loadSettings() merging with defaults.
 *
 * The config is namespaced by feature:
 *   {
 *     "autorename": { runAfterFirstTurn, refreshTurns, debug },
 *     "nudge": { everyNModelTurns, runOnFirstMessage, preamble, overrideCWDRulesFile, rulesFallback, rulesFile }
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
	 * Show a per-request breakdown of each rename (prefill / think / respond
	 * tokens, finish reason, wall time) as a notification. Default: false.
	 */
	debug: boolean;
}

export interface NudgeSettings {
	/**
	 * Re-inject the rules once N model turns (assistant responses) have run
	 * since the last injected rules message. The count carries across user
	 * turns, so one heavy prompt can schedule the next injection. Minimum 1, a
	 * value below 1 falls back to the default. Use a large value to disable the
	 * periodic re-injection. Default: 10.
	 */
	everyNModelTurns: number;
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
	 * Filename of the project-local rules override, looked up in the current
	 * working directory at injection time. A non-empty file there supplies the
	 * rules instead of rulesFile and rulesFallback, so creating or editing it is
	 * picked up without a reload. While one is in effect the status pill shows
	 * `nudge: <filename>`.
	 *
	 * Write the string `@global-rules@` inside that file where the rulesFile
	 * text should appear, so a project can add to the global rules instead of
	 * replacing them.
	 *
	 * Must end in `.md`. Empty = disabled. Default: "NUDGE.md".
	 */
	overrideCWDRulesFile: string;
	/**
	 * Inline rules text (FALLBACK). Used only when overrideCWDRulesFile and
	 * rulesFile are empty, missing, unreadable, or rejected for not ending in
	 * `.md`.
	 */
	rulesFallback: string;
	/**
	 * Path to a file with the rules text (PRIMARY over rulesFallback, and the
	 * text that the `@global-rules@` placeholder expands to). Read at injection
	 * time (a leading `~` expands to the home directory), so edits apply without
	 * a reload. Must end in `.md`.
	 */
	rulesFile: string;
}

export interface ContextPluginSettings {
	autorename: AutorenameSettings;
	nudge: NudgeSettings;
}

export const DEFAULT_SETTINGS: ContextPluginSettings = {
	autorename: {
		runAfterFirstTurn: true,
		refreshTurns: 5,
		debug: false,
	},
	nudge: {
		everyNModelTurns: 10,
		runOnFirstMessage: true,
		preamble: DEFAULT_RULES_PREAMBLE,
		overrideCWDRulesFile: "NUDGE.md",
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
			runAfterFirstTurn: coerceBoolean(
				autorenameRaw.runAfterFirstTurn,
				DEFAULT_SETTINGS.autorename.runAfterFirstTurn,
			),
			refreshTurns: coerceNonNegativeInt(
				autorenameRaw.refreshTurns ?? raw.autonameRefreshTurns,
				DEFAULT_SETTINGS.autorename.refreshTurns,
			),
			debug: coerceBoolean(autorenameRaw.debug, DEFAULT_SETTINGS.autorename.debug),
		},
		nudge: {
			// The old everyNTurns key counted user turns. The unit changed, so its
			// value is not carried over: a stale config falls back to the default.
			everyNModelTurns: coercePositiveInt(
				nudgeRaw.everyNModelTurns,
				DEFAULT_SETTINGS.nudge.everyNModelTurns,
			),
			runOnFirstMessage: coerceBoolean(
				nudgeRaw.runOnFirstMessage,
				DEFAULT_SETTINGS.nudge.runOnFirstMessage,
			),
			preamble: coerceString(
				nudgeRaw.preamble,
				DEFAULT_SETTINGS.nudge.preamble,
			),
			// The old overrideRulesFile key is the same setting under a clearer
			// name, so its value carries over.
			overrideCWDRulesFile: coerceString(
				nudgeRaw.overrideCWDRulesFile ?? nudgeRaw.overrideRulesFile,
				DEFAULT_SETTINGS.nudge.overrideCWDRulesFile,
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
