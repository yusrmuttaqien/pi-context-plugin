/**
 * Unit tests for the rules nudge's rules text resolution.
 *
 * Run with `npm test`. The module under test imports only Node builtins, so
 * these run with plain Node and pi absent. Rules files are written to a
 * temporary directory, so nothing in the user's home is touched.
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GLOBAL_RULES_PLACEHOLDER,
  resolveRules,
  rulesNotice,
  rulesSources,
  rulesWarnings,
} from "../src/rules-nudge/rules.ts";

const tmp = mkdtempSync(join(tmpdir(), "rules-nudge-test-"));
after(() => rmSync(tmp, { recursive: true, force: true }));


const dir = (name: string): string => {
  const path = join(tmp, name);
  mkdirSync(path, { recursive: true });
  return path;
};

const write = (rel: string, text: string): string => {
  const path = join(tmp, rel);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
};

/** Resolve with a project directory that holds no override file. */
const bare = (name: string) => ({
  cwd: dir(name),
  rulesFile: write(`${name}/GLOBAL_RULES.md`, "global rules"),
});

test("the configured rulesFile supplies the rules and the notice names it", () => {
  const { cwd, rulesFile } = bare("base");
  const resolved = resolveRules("NUDGE.md", rulesFile, "inline rules", cwd);
  assert.equal(resolved.rules, "global rules");
  assert.equal(resolved.usedBaseDirectly, true);
  assert.equal(resolved.baseLabel, `GLOBAL_RULES.md`);
  assert.deepEqual(resolved.warnings, []);
});

test("the notice names every file that supplied text, in the order the text appears", () => {
  dir("notice-a");
  write("notice-a/GLOBAL_RULES.md", "global rules");
  const onlyBase = resolveRules("", `${tmp}/notice-a/GLOBAL_RULES.md`, "", join(tmp, "notice-a"));
  assert.equal(rulesNotice(onlyBase), "applied rules from GLOBAL_RULES.md.");

  const inlineBase = resolveRules("", "", "inline rules", dir("notice-b"));
  assert.equal(rulesNotice(inlineBase), "applied rules from inline rulesFallback.");

  const { cwd, rulesFile } = bare("notice-c");
  write("notice-c/NUDGE.md", `project rules\n${GLOBAL_RULES_PLACEHOLDER}`);
  const both = resolveRules("NUDGE.md", rulesFile, "", cwd);
  assert.equal(
    rulesNotice(both),
    "applied rules from NUDGE.md + GLOBAL_RULES.md.",
  );

  dir("notice-d");
  write("notice-d/NUDGE.md", "project rules");
  const projectOnly = resolveRules("NUDGE.md", "", "", join(tmp, "notice-d"));
  assert.equal(
    rulesNotice(projectOnly),
    "applied rules from NUDGE.md.",
  );
});

test("the notice reports an ignored config value instead of dropping it silently", () => {
  const resolved = resolveRules("", `${tmp}/global/rules.txt`, "inline rules", dir("notice-e"));
  assert.equal(
    rulesNotice(resolved),
    "applied rules from inline rulesFallback. Ignored nudge.rulesFile: must end in .md.",
  );

  const nothing = resolveRules("", `${tmp}/global/rules.txt`, "", dir("notice-f"));
  assert.equal(
    rulesNotice(nothing),
    "nothing injected. Ignored nudge.rulesFile: must end in .md.",
  );
});

test("the default NUDGE.md in the working directory supplies the rules instead", () => {
  const { cwd, rulesFile } = bare("override");
  write("override/NUDGE.md", "  project rules  ");
  const resolved = resolveRules("NUDGE.md", rulesFile, "inline rules", cwd);
  assert.equal(resolved.rules, "project rules");
  assert.equal(resolved.usedOverride, true);
  assert.equal(resolved.usedBaseDirectly, false);
  assert.equal(resolved.overrideName, "NUDGE.md");
});

test("an empty or absent override falls through to the global rules", () => {
  const { cwd, rulesFile } = bare("fallthrough");
  write("fallthrough/NUDGE.md", "   \n");
  const resolved = resolveRules("NUDGE.md", rulesFile, "inline rules", cwd);
  assert.equal(resolved.rules, "global rules");
  assert.equal(resolved.usedOverride, false);
});

test("the placeholder pulls the global rules in, wherever it is written", () => {
  const { cwd, rulesFile } = bare("splice");
  write(
    "splice/NUDGE.md",
    [`# This repo only`, `use pnpm`, GLOBAL_RULES_PLACEHOLDER, ``, `Last word.`, GLOBAL_RULES_PLACEHOLDER].join("\n"),
  );
  const resolved = resolveRules("NUDGE.md", rulesFile, "inline rules", cwd);
  assert.equal(resolved.rules, ["# This repo only", "use pnpm", "global rules", "", "Last word.", "global rules"].join("\n"));
  assert.equal(resolved.splicedBase, true);
  assert.equal(resolved.overrideName, "NUDGE.md");
  assert.equal(resolved.baseLabel, `GLOBAL_RULES.md`);
});

test("a placeholder inside the global rules is not expanded again", () => {
  const { cwd } = bare("recursive");
  const rulesFile = write("recursive/GLOBAL_RULES.md", `global text ${GLOBAL_RULES_PLACEHOLDER}`);
  write("recursive/NUDGE.md", `project text ${GLOBAL_RULES_PLACEHOLDER}`);
  const resolved = resolveRules("NUDGE.md", rulesFile, "", cwd);
  assert.equal(resolved.rules, `project text global text ${GLOBAL_RULES_PLACEHOLDER}`);
});

test("a placeholder with no global rules leaves nothing and says so", () => {
  const cwd = dir("nosplice");
  write("nosplice/NUDGE.md", `project text ${GLOBAL_RULES_PLACEHOLDER}`);
  const resolved = resolveRules("NUDGE.md", "", "", cwd);
  assert.equal(resolved.rules, "project text");
  assert.equal(resolved.splicedBase, false);
  assert.match(resolved.warnings.join(" "), /no global rules to splice/);
});

test("a rulesFile that starts with ~ resolves against the home directory", () => {
  const home = dir("tilde-home");
  write("tilde-home/GLOBAL_RULES.md", "tilde rules");
  const realHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const resolved = resolveRules("", "~/GLOBAL_RULES.md", "", dir("tilde-proj"));
    assert.equal(resolved.rules, "tilde rules");
    assert.equal(resolved.baseLabel, "GLOBAL_RULES.md");
  } finally {
    process.env.HOME = realHome;
  }
});

test("a rules path that does not end in .md is ignored and reported", () => {
  const cwd = dir("badsuffix");
  const resolved = resolveRules("", join(cwd, "GLOBAL_RULES.txt"), "inline rules", cwd);
  assert.equal(resolved.rules, "inline rules");
  assert.equal(resolved.baseLabel, "inline rulesFallback");
  assert.match(resolved.warnings.join(" "), /ignored nudge\.rulesFile: must end in \.md/);

  const upper = resolveRules("", write("badsuffix/RULES.MD", "upper case suffix"), "", cwd);
  assert.equal(upper.rules, "upper case suffix");
});

test("an override name that does not end in .md is ignored and reported", () => {
  const { cwd, rulesFile } = bare("badoverride");
  write("badoverride/rules.md", "project rules");
  const resolved = resolveRules("rules.markdown", rulesFile, "inline rules", cwd);
  assert.equal(resolved.rules, "global rules");
  assert.equal(resolved.usedOverride, false);
  assert.match(
    resolved.warnings.join(" "),
    /ignored nudge\.overrideCWDRulesFile: must end in \.md/,
  );
});

test("rulesSources lists each file once, in the order the notice shows it", () => {
  const baseOnly = bare("sources-a");
  const clean = resolveRules("", baseOnly.rulesFile, "", baseOnly.cwd);
  assert.deepEqual(rulesSources(clean), ["GLOBAL_RULES.md"]);
  assert.equal(rulesWarnings(clean), "");

  const { cwd, rulesFile } = bare("sources-b");
  write("sources-b/NUDGE.md", `project rules\n${GLOBAL_RULES_PLACEHOLDER}`);
  const spliced = resolveRules("NUDGE.md", rulesFile, "", cwd);
  assert.deepEqual(rulesSources(spliced), ["NUDGE.md", "GLOBAL_RULES.md"]);

  const empty = resolveRules("", "", "", dir("sources-c"));
  assert.deepEqual(rulesSources(empty), []);

  const ignored = resolveRules("", `${tmp}/sources-a/rules.txt`, "inline rules", baseOnly.cwd);
  assert.equal(rulesWarnings(ignored), "Ignored nudge.rulesFile: must end in .md.");
});

test("with nothing usable configured, nothing is resolved", () => {
  const resolved = resolveRules("", "", "", dir("empty"));
  assert.equal(resolved.rules, "");
  assert.equal(resolved.usedBaseDirectly, false);
  assert.deepEqual(resolved.warnings, []);
});
