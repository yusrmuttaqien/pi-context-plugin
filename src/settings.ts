/**
 * Extension settings.
 *
 * A JSON file in pi's agent dir (env-var path override), scaffoldSettings()
 * to create/fill the file, and loadSettings() merging with defaults.
 *
 * The config is namespaced by feature:
 *   {
 *     "autoname": { systemPromptPrefix, refreshTurns, removeEntries }
 *   }
 *
 * loadSettings() and scaffoldSettings() transparently migrate the old flat
 * format (autonameSystemPromptPrefix, autonameRefreshTurns) and drop the
 * removed compaction block (compactionSystemPromptPrefix, compactionMaxTokens,
 * recallKeyBudget, compactionTargetWords, tokensPerWord, padding).
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const SETTINGS_PATH_DEFAULT = join(getAgentDir(), "pi-context-plugin-config.json");
const settingsPath = (): string =>
	process.env.PI_CONTEXT_PLUGIN_CONFIG_PATH ?? SETTINGS_PATH_DEFAULT;
/** Backwards-compat export. Resolves at access time, not import time. */
export const SETTINGS_PATH = settingsPath();

export interface AutonameSettings {
	/**
	 * Injected at the start of the auto-rename system prompt.
	 * Empty string = no injection (default).
	 */
	systemPromptPrefix: string;
	/**
	 * Re-evaluate the session title every N settled turns.
	 * 0 = one-shot (name only after the first settled turn).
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

export interface ContextPluginSettings {
	autoname: AutonameSettings;
}

export const DEFAULT_SETTINGS: ContextPluginSettings = {
	autoname: {
		systemPromptPrefix: "",
		refreshTurns: 5,
		removeEntries: true,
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
	const autonameRaw = asRecord(raw.autoname);

	return {
		autoname: {
			systemPromptPrefix: coerceString(
				autonameRaw.systemPromptPrefix ?? raw.autonameSystemPromptPrefix,
				DEFAULT_SETTINGS.autoname.systemPromptPrefix,
			),
			refreshTurns: coerceNonNegativeInt(
				autonameRaw.refreshTurns ?? raw.autonameRefreshTurns,
				DEFAULT_SETTINGS.autoname.refreshTurns,
			),
			removeEntries: coerceBoolean(
				autonameRaw.removeEntries,
				DEFAULT_SETTINGS.autoname.removeEntries,
			),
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

		const next = normalize(raw) as Record<string, unknown>;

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
