/**
 * Unit tests for the rules nudge's session-entry analysis.
 *
 * Run with `npm test`. The module under test imports nothing of its own, so
 * these run with plain Node and pi absent. The entry shapes below match what pi
 * writes to session files: `type: "message"` with `message.role`, and
 * `type: "custom"` / `type: "custom_message"` with `customType`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { countUserTurns, readNudgePausedFlag } from "../src/rules-nudge/entries.ts";

const user = () => ({ type: "message", message: { role: "user" } });
const assistant = () => ({ type: "message", message: { role: "assistant" } });
const otherCustomMessage = () => ({
  type: "custom_message",
  customType: "mnemon",
  content: "recall",
  display: false,
});
const paused = (value: boolean) => ({
  type: "custom",
  customType: "rules-nudge-paused",
  data: { paused: value },
});

test("countUserTurns numbers the run that is starting", () => {
  // Pi has not appended the running prompt yet, so an empty branch is turn 1.
  assert.equal(countUserTurns([]), 1);
  assert.equal(countUserTurns([user(), assistant()]), 2);
  assert.equal(countUserTurns([user(), assistant(), user(), assistant()]), 3);
});

test("countUserTurns skips the +1 when the prompt is already stored", () => {
  // A branch ending in a user message is what a Pi build that appends the
  // prompt before the hook looks like, and also an aborted run with no output.
  assert.equal(countUserTurns([user(), assistant(), user()]), 2);
});

test("countUserTurns ignores anything that is not a user message", () => {
  const entries = [user(), assistant(), assistant(), otherCustomMessage(), paused(false)];
  assert.equal(countUserTurns(entries), 2);
});

test("readNudgePausedFlag reads the latest pause flag, defaulting to active", () => {
  assert.equal(readNudgePausedFlag({ getEntries: () => [] }), false);
  assert.equal(readNudgePausedFlag({ getEntries: () => [paused(true)] }), true);
  assert.equal(readNudgePausedFlag({ getEntries: () => [paused(true), paused(false)] }), false);
  assert.equal(readNudgePausedFlag({ getEntries: () => [paused(true), otherCustomMessage()] }), true);
  assert.equal(readNudgePausedFlag({}), false);
  assert.equal(readNudgePausedFlag(undefined), false);
});
