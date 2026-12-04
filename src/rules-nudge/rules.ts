/**
 * Rules text resolution for the rules nudge.
 *
 * A leaf module: it reads rules files from disk and reports where the text came
 * from. Its only imports are Node builtins, so `npm test` runs
 * `test/rules.test.ts` against it directly with pi absent. Keep it that way.
 *
 * Two layers, highest first:
 * 1. `overrideCWDRulesFile`, looked up in the current working directory. A
 *    non-empty file there supplies the rules. Its `@global-rules@` placeholder
 *    expands to layer 2, so a project can add to the global rules instead of
 *    replacing them.
 * 2. `rulesFile`, then `rulesFallback` inline.
 *
 * Both paths must end in `.md`. A value that does not is ignored and reported
 * in `warnings`, because silently dropping it looks like the feature broke.
 *
 * The notice names files by name only, so it stays short enough to read in one
 * line. The paths stay in the config, where the user put them.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

/** Placeholder inside an override file that expands to the global rules. */
export const GLOBAL_RULES_PLACEHOLDER = "@global-rules@";

/** Config keys, as the user must write them. Used in report strings. */
const KEY_RULES_FILE = "nudge.rulesFile";
const KEY_OVERRIDE = "nudge.overrideCWDRulesFile";

export interface ResolvedRules {
  /** Text to inject. Empty means the caller skips the injection. */
  rules: string;
  /** The cwd override supplied the text. */
  usedOverride: boolean;
  /** Name of that file, as configured. This is what the notice shows. */
  overrideName: string | null;
  /** The placeholder pulled the base rules into the override text. */
  splicedBase: boolean;
  /** No override was in effect, so the base rules supplied the text. */
  usedBaseDirectly: boolean;
  /** Basename of the base rules file, or `inline rulesFallback`. */
  baseLabel: string | null;
  /** Config values that were ignored, in short form. */
  warnings: string[];
}

/** True for a path or filename ending in `.md`, any letter case. */
function hasMdExtension(value: string): boolean {
  return /\.md$/i.test(value.trim());
}

/** Basename of a path, for the short form shown in the notice. */
function baseName(value: string): string {
  return value.replace(/\/+$/, "").split("/").pop() ?? value;
}

/** Expand a leading `~` to the home directory. */
function expandPath(value: string): string {
  return value.startsWith("~") ? value.replace(/^~/, homedir()) : value;
}

/** Read a file, trimmed. Empty string when it is missing or unreadable. */
function readText(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/**
 * Return the override filename when `<cwd>/<overrideFileName>` exists with
 * non-empty content, else null. The status pill uses this, so the pill and the
 * injection agree on what is in effect.
 */
export function findOverrideRulesFile(
  overrideFileName: string,
  cwd: string,
): string | null {
  if (!overrideFileName || !hasMdExtension(overrideFileName)) return null;
  return readText(resolve(cwd, overrideFileName)) ? overrideFileName : null;
}

/**
 * Resolve the rules text to inject, in the order documented above.
 * `rules` is empty when nothing usable was found.
 */
export function resolveRules(
  overrideFileName: string,
  rulesFile: string,
  fallback: string,
  cwd: string,
): ResolvedRules {
  const warnings: string[] = [];

  // Layer 2: rulesFile, then the inline fallback.
  let base = "";
  let baseLabel: string | null = null;
  if (rulesFile) {
    if (!hasMdExtension(rulesFile)) {
      warnings.push(`ignored ${KEY_RULES_FILE}: must end in .md`);
    } else {
      const text = readText(expandPath(rulesFile));
      if (text) {
        base = text;
        baseLabel = baseName(rulesFile);
      }
    }
  }
  if (!base && fallback.trim()) {
    base = fallback.trim();
    baseLabel = "inline rulesFallback";
  }

  // Layer 1: the cwd override.
  let overrideName: string | null = null;
  let overrideText = "";
  if (overrideFileName) {
    if (!hasMdExtension(overrideFileName)) {
      warnings.push(`ignored ${KEY_OVERRIDE}: must end in .md`);
    } else {
      const text = readText(resolve(cwd, overrideFileName));
      if (text) {
        overrideName = overrideFileName;
        overrideText = text;
      }
    }
  }

  if (!overrideText) {
    return {
      rules: base,
      usedOverride: false,
      overrideName: null,
      splicedBase: false,
      usedBaseDirectly: base !== "",
      baseLabel,
      warnings,
    };
  }

  if (!overrideText.includes(GLOBAL_RULES_PLACEHOLDER)) {
    return {
      rules: overrideText,
      usedOverride: true,
      overrideName,
      splicedBase: false,
      usedBaseDirectly: false,
      baseLabel: null,
      warnings,
    };
  }

  // split/join replaces every occurrence and never re-reads the inserted text,
  // so a placeholder written inside the global rules stays literal.
  const rules = overrideText.split(GLOBAL_RULES_PLACEHOLDER).join(base).trim();
  if (!base) {
    warnings.push(`no global rules to splice into ${overrideFileName}`);
  }
  return {
    rules,
    usedOverride: true,
    overrideName,
    splicedBase: base !== "",
    usedBaseDirectly: false,
    baseLabel: base ? baseLabel : null,
    warnings,
  };
}

/**
 * The files that supplied the injected text, by name, in the order the text
 * appears. Empty when nothing was resolved. The notice and `/nudge status` both
 * read this, so they can never disagree about what is in force.
 */
export function rulesSources(resolved: ResolvedRules): string[] {
  const sources: string[] = [];
  if (resolved.usedOverride && resolved.overrideName) sources.push(resolved.overrideName);
  if ((resolved.splicedBase || resolved.usedBaseDirectly) && resolved.baseLabel) {
    sources.push(resolved.baseLabel);
  }
  return sources;
}

/** The ignored config values as one display sentence. Empty string when none. */
export function rulesWarnings(resolved: ResolvedRules): string {
  if (!resolved.warnings.length) return "";
  return resolved.warnings.map((w) => w[0].toUpperCase() + w.slice(1)).join(". ") + ".";
}

/**
 * The one-line report shown as the injection notice. It names each file that
 * supplied text, by basename, in the order the text appears. It ends with any
 * ignored config values.
 */
export function rulesNotice(resolved: ResolvedRules): string {
  const warnings = rulesWarnings(resolved);
  const text = resolved.rules
    ? `applied rules from ${rulesSources(resolved).join(" + ")}.`
    : "nothing injected.";
  return warnings ? `${text} ${warnings}` : text;
}
