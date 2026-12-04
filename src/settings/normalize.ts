/**
 * The shape and defaults of the extension config, and the migration from older
 * key names.
 *
 * A leaf module: it touches no file, no path, and no plugin import, so
 * `npm test` runs `test/settings.test.ts` against it directly with pi absent.
 * The only thing it cannot know is the default rules preamble, which lives in
 * prompts.ts. Callers pass that through `defaults`.
 *
 * The config is namespaced by feature:
 *   {
 *     "autorename": { runAfterFirstTurn, refreshTurns, debug },
 *     "nudge": { everyNModelTurns, runOnFirstMessage, preamble, overrideCWDRulesFile, rulesFallback, rulesFile }
 *   }
 *
 * normalize() also folds in the old flat format
 * (autonameSystemPromptPrefix, autonameRefreshTurns) and the old `autoname`
 * block (now `autorename`).
 */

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

/** The one default this module cannot supply on its own. */
export interface ConfigDefaults {
	/** The built-in reminder preamble, from prompts.ts. */
	rulesPreamble: string;
}

/** Every default except the preamble. */
const BASE_DEFAULTS = {
	autorename: {
		runAfterFirstTurn: true,
		refreshTurns: 5,
		debug: false,
	},
	nudge: {
		everyNModelTurns: 10,
		runOnFirstMessage: true,
		overrideCWDRulesFile: "NUDGE.md",
		rulesFallback: "",
		rulesFile: "",
	},
};

/** The full default config, used when no config file exists yet. */
export function defaultSettings(defaults: ConfigDefaults): ContextPluginSettings {
	return {
		autorename: { ...BASE_DEFAULTS.autorename },
		nudge: { ...BASE_DEFAULTS.nudge, preamble: defaults.rulesPreamble },
	};
}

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
 * compaction block is ignored here (dropped by the caller in scaffold).
 */
export function normalize(
	raw: Record<string, unknown>,
	defaults: ConfigDefaults,
): ContextPluginSettings {
	const base = defaultSettings(defaults);
	const autorenameRaw = asRecord(raw.autorename ?? raw.autoname);
	const nudgeRaw = asRecord(raw.nudge);

	return {
		autorename: {
			runAfterFirstTurn: coerceBoolean(
				autorenameRaw.runAfterFirstTurn,
				base.autorename.runAfterFirstTurn,
			),
			refreshTurns: coerceNonNegativeInt(
				autorenameRaw.refreshTurns ?? raw.autonameRefreshTurns,
				base.autorename.refreshTurns,
			),
			debug: coerceBoolean(autorenameRaw.debug, base.autorename.debug),
		},
		nudge: {
			// The old everyNTurns key counted user turns. The unit changed, so its
			// value is not carried over: a stale config falls back to the default.
			everyNModelTurns: coercePositiveInt(
				nudgeRaw.everyNModelTurns,
				base.nudge.everyNModelTurns,
			),
			runOnFirstMessage: coerceBoolean(
				nudgeRaw.runOnFirstMessage,
				base.nudge.runOnFirstMessage,
			),
			preamble: coerceString(nudgeRaw.preamble, base.nudge.preamble),
			// The old overrideRulesFile key is the same setting under a clearer
			// name, so its value carries over.
			overrideCWDRulesFile: coerceString(
				nudgeRaw.overrideCWDRulesFile ?? nudgeRaw.overrideRulesFile,
				base.nudge.overrideCWDRulesFile,
			),
			// rulesFallback was `rules`; read the old key as a migration
			// fallback so existing configs carry over on the next scaffold.
			rulesFallback: coerceString(
				nudgeRaw.rulesFallback ?? nudgeRaw.rules,
				base.nudge.rulesFallback,
			),
			rulesFile: coerceString(nudgeRaw.rulesFile, base.nudge.rulesFile),
		},
	};
}

/**
 * Top-level keys the migration folds into the nested structure or drops.
 * The compaction keys are no longer read; they're listed so the config file is
 * rewritten without them rather than preserving them.
 */
export const MIGRATED_OR_REMOVED_KEYS = new Set([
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
