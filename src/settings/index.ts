/**
 * Extension settings file.
 *
 * The config lives in pi's agent dir, with an env-var path override.
 * `scaffoldSettings()` creates or rewrites that file, and `loadSettings()`
 * merges it with the defaults. The value rules, the defaults themselves, and the
 * key migrations live in ./normalize.ts, which has no pi imports.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { DEFAULT_RULES_PREAMBLE } from "../prompts.js";
import {
	MIGRATED_OR_REMOVED_KEYS,
	defaultSettings,
	normalize,
	type ConfigDefaults,
	type ContextPluginSettings,
} from "./normalize.js";

export type {
	AutorenameSettings,
	ContextPluginSettings,
	NudgeSettings,
} from "./normalize.js";

/** The default this module adds to the value rules. */
const DEFAULTS: ConfigDefaults = { rulesPreamble: DEFAULT_RULES_PREAMBLE };

const settingsPath = (): string =>
	process.env.PI_CONTEXT_PLUGIN_CONFIG_PATH ??
	join(getAgentDir(), "pi-context-plugin-config.json");

const readJson = (path: string): Record<string, unknown> | null => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
};

export function loadSettings(): ContextPluginSettings {
	const parsed = readJson(settingsPath());
	if (!parsed || typeof parsed !== "object") return normalize({}, DEFAULTS);
	return normalize(parsed, DEFAULTS);
}

/**
 * Ensure the config file exists in the nested structure.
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
			writeFileSync(path, `${JSON.stringify(defaultSettings(DEFAULTS), null, 2)}\n`);
			return;
		}

		const parsed = readJson(path);
		if (!parsed || typeof parsed !== "object") return; // don't clobber
		const raw = parsed as Record<string, unknown>;

		const next = normalize(raw, DEFAULTS) as unknown as Record<string, unknown>;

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
