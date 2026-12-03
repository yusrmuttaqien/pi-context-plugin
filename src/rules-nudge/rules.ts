/**
 * Rules text resolution for the rules nudge.
 *
 * A leaf module: it reads rules files from disk and reports where the text came
 * from. Its only imports are Node builtins, so `npm test` runs
 * `test/rules.test.ts` against it directly with pi absent. Keep it that way.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

/** Where the resolved rules text came from. */
export type RulesSource = "override" | "file" | "fallback";

export interface ResolvedRules {
  rules: string;
  source: RulesSource;
  /** The override filename, when source is "override" (else null). */
  fileName: string | null;
}

/** Expand a leading `~` to the home directory. */
function expandPath(p: string): string {
  return p.startsWith("~") ? p.replace(/^~/, homedir()) : p;
}

/**
 * Return the override filename if `<cwd>/<overrideRulesFile>` exists and has
 * non-empty content (i.e. would be used as the rules), else null.
 */
export function findOverrideRulesFile(overrideRulesFile: string, cwd: string): string | null {
  if (!overrideRulesFile) return null;
  try {
    const text = readFileSync(resolve(cwd, overrideRulesFile), "utf8").trim();
    return text ? overrideRulesFile : null;
  } catch {
    return null;
  }
}

/**
 * Resolve the rules text for this injection, in precedence order:
 * 1. `overrideRulesFile` — looked up in the current working directory (a
 *    project-local override; highest precedence).
 * 2. `rulesFile` — a fixed path (a leading `~` expands to home).
 * 3. `fallback` — inline rules text.
 * Returns empty `rules` when nothing is available (caller skips silently).
 */
export function resolveRules(
  overrideRulesFile: string,
  rulesFile: string,
  fallback: string,
  cwd: string,
): ResolvedRules {
  const ov = findOverrideRulesFile(overrideRulesFile, cwd);
  if (ov) {
    const text = readFileSync(resolve(cwd, ov), "utf8").trim();
    if (text) return { rules: text, source: "override", fileName: ov };
  }
  if (rulesFile) {
    try {
      const text = readFileSync(expandPath(rulesFile), "utf8").trim();
      if (text) return { rules: text, source: "file", fileName: null };
    } catch {
      // Unreadable/missing: fall through to the inline fallback.
    }
  }
  return { rules: fallback.trim(), source: "fallback", fileName: null };
}

/**
 * Display path for the resolved rules, shown in the injection notice. Home is
 * collapsed back to `~` so a configured path reads as the user wrote it.
 */
export function rulesSourceLabel(
  resolved: ResolvedRules,
  cwd: string,
  configuredRulesFile: string,
): string {
  if (resolved.source === "override") return resolve(cwd, resolved.fileName ?? "");
  if (resolved.source === "file") {
    const home = homedir();
    return configuredRulesFile.startsWith(home)
      ? "~" + configuredRulesFile.slice(home.length)
      : configuredRulesFile;
  }
  return "inline rulesFallback";
}
