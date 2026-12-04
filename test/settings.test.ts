/**
 * Unit tests for the config value rules and key migrations.
 *
 * Run with `npm test`. The module under test has no file, path, or plugin
 * imports, so these run with plain Node and pi absent.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
	defaultSettings,
	normalize,
} from "../src/settings/normalize.ts";

const DEFAULTS = { rulesPreamble: "[built-in preamble]" };

test("an empty config yields the defaults", () => {
	assert.deepEqual(normalize({}, DEFAULTS), defaultSettings(DEFAULTS));
	const s = normalize({}, DEFAULTS);
	assert.equal(s.nudge.everyNModelTurns, 10);
	assert.equal(s.nudge.overrideCWDRulesFile, "NUDGE.md");
	assert.equal(s.nudge.preamble, "[built-in preamble]");
	assert.equal(s.autorename.refreshTurns, 5);
});

test("a written value wins over the default", () => {
	const s = normalize(
		{ nudge: { everyNModelTurns: 3, overrideCWDRulesFile: "", rulesFile: "~/r.md" } },
		DEFAULTS,
	);
	assert.equal(s.nudge.everyNModelTurns, 3);
	assert.equal(s.nudge.overrideCWDRulesFile, "");
	assert.equal(s.nudge.rulesFile, "~/r.md");
	assert.equal(s.nudge.rulesFallback, "");
});

test("the old overrideRulesFile key carries its value to the new key", () => {
	assert.equal(
		normalize({ nudge: { overrideRulesFile: ".pi-rules.md" } }, DEFAULTS).nudge
			.overrideCWDRulesFile,
		".pi-rules.md",
	);
	// The new key is the one to write, so it wins when both are present.
	assert.equal(
		normalize(
			{ nudge: { overrideRulesFile: ".pi-rules.md", overrideCWDRulesFile: "NUDGE.md" } },
			DEFAULTS,
		).nudge.overrideCWDRulesFile,
		"NUDGE.md",
	);
});

test("the old everyNTurns key is dropped, because the unit changed", () => {
	const s = normalize({ nudge: { everyNTurns: 5 } }, DEFAULTS);
	assert.equal(s.nudge.everyNModelTurns, 10);
});

test("the old rules key carries its value to rulesFallback", () => {
	assert.equal(
		normalize({ nudge: { rules: "old inline rules" } }, DEFAULTS).nudge.rulesFallback,
		"old inline rules",
	);
});

test("the old flat and autoname keys migrate into autorename", () => {
	const s = normalize(
		{ autonameRefreshTurns: 9, autoname: { runAfterFirstTurn: false, debug: true } },
		DEFAULTS,
	);
	assert.equal(s.autorename.refreshTurns, 9);
	assert.equal(s.autorename.runAfterFirstTurn, false);
	assert.equal(s.autorename.debug, true);
	// The newer name wins over the old block when both are present.
	assert.equal(
		normalize({ autoname: { debug: true }, autorename: { debug: false } }, DEFAULTS)
			.autorename.debug,
		false,
	);
});

test("a value of the wrong type falls back to the default", () => {
	const s = normalize(
		{
			autorename: { refreshTurns: "5", debug: "yes" },
			nudge: { everyNModelTurns: 0, runOnFirstMessage: 1, overrideCWDRulesFile: null },
		},
		DEFAULTS,
	);
	assert.equal(s.autorename.refreshTurns, 5);
	assert.equal(s.autorename.debug, false);
	assert.equal(s.nudge.everyNModelTurns, 10);
	assert.equal(s.nudge.runOnFirstMessage, true);
	assert.equal(s.nudge.overrideCWDRulesFile, "NUDGE.md");
});

test("a block that is not an object is treated as absent", () => {
	const s = normalize({ nudge: "on", autorename: [] }, DEFAULTS);
	assert.deepEqual(s, defaultSettings(DEFAULTS));
});
