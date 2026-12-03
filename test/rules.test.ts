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
import { resolveRules, rulesSourceLabel } from "../src/rules-nudge/rules.ts";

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

test("the project override wins over rulesFile and rulesFallback", () => {
  const projectDir = dir("project");
  write("project/.pi-rules.md", "  project rules  ");
  const globalFile = write("global/GLOBAL_RULES.md", "global rules");

  const resolved = resolveRules(".pi-rules.md", globalFile, "inline rules", projectDir);
  assert.equal(resolved.rules, "project rules");
  assert.equal(resolved.source, "override");
  assert.equal(resolved.fileName, ".pi-rules.md");
});

test("an absent or empty override falls through to the next source", () => {
  const projectDir = dir("fallthrough");
  const globalFile = write("fallthrough/GLOBAL_RULES.md", "global rules");

  const missing = resolveRules(".pi-rules.md", globalFile, "inline rules", projectDir);
  assert.equal(missing.source, "file");
  assert.equal(missing.rules, "global rules");

  write("fallthrough/.pi-rules.md", "   \n");
  const empty = resolveRules(".pi-rules.md", globalFile, "inline rules", projectDir);
  assert.equal(empty.source, "file");
});

test("an unreadable rulesFile falls through to the inline fallback", () => {
  const resolved = resolveRules(
    "",
    join(tmp, "does-not-exist", "GLOBAL_RULES.md"),
    "  inline rules  ",
    tmp,
  );
  assert.equal(resolved.source, "fallback");
  assert.equal(resolved.rules, "inline rules");
});

test("with no file configured, the inline fallback is used", () => {
  const resolved = resolveRules("", "", "fallback rules", tmp);
  assert.equal(resolved.source, "fallback");
  assert.equal(resolved.rules, "fallback rules");
});

test("a leading ~ in rulesFile expands to the home directory", () => {
  // os.homedir() honours $HOME, so pointing it at the temp directory makes a
  // ~/ path resolvable without writing into the real home.
  const home = process.env.HOME;
  process.env.HOME = tmp;
  try {
    write("home-rules/GLOBAL_RULES.md", "home rules");
    const resolved = resolveRules("", "~/home-rules/GLOBAL_RULES.md", "", tmp);
    assert.equal(resolved.source, "file");
    assert.equal(resolved.rules, "home rules");
  } finally {
    process.env.HOME = home;
  }
});

test("rulesSourceLabel shows the file the rules came from", () => {
  const home = "/Users/tester";
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const file = { rules: "r", source: "file" as const, fileName: null };
    assert.equal(
      rulesSourceLabel(file, "/tmp", `${home}/Documents/GLOBAL_RULES.md`),
      "~/Documents/GLOBAL_RULES.md",
    );
    assert.equal(rulesSourceLabel(file, "/tmp", "/etc/rules/global.md"), "/etc/rules/global.md");

    const override = { rules: "r", source: "override" as const, fileName: ".pi-rules.md" };
    assert.equal(rulesSourceLabel(override, "/repo/app", ""), "/repo/app/.pi-rules.md");

    const fallback = { rules: "r", source: "fallback" as const, fileName: null };
    assert.equal(rulesSourceLabel(fallback, "/repo", ""), "inline rulesFallback");
  } finally {
    process.env.HOME = originalHome;
  }
});
