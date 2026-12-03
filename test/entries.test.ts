/**
 * Unit tests for the rules nudge's session-entry analysis.
 *
 * Run with `npm test`. The module under test imports nothing of its own, so
 * these run with plain Node and pi absent. The entry shapes below match what pi
 * writes to session files: `type: "message"` with `message.role`, and
 * `type: "custom_message"` with `customType`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  countModelTurnsSinceNudge,
  countNudgeMessages,
  countUserTurns,
  readNudgePausedFlag,
} from "../src/rules-nudge/entries.ts";

const user = () => ({ type: "message", message: { role: "user" } });
const assistant = () => ({ type: "message", message: { role: "assistant" } });
const toolResult = () => ({ type: "message", message: { role: "toolResult" } });
const nudge = () => ({
  type: "custom_message",
  customType: "rules-nudge",
  content: "rules",
  display: false,
});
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

test("countModelTurnsSinceNudge counts assistant entries with no marker", () => {
  assert.equal(countModelTurnsSinceNudge([]), 0);
  assert.equal(countModelTurnsSinceNudge([user(), assistant(), assistant()]), 2);
});

test("countModelTurnsSinceNudge ignores anything that is not an assistant response", () => {
  const entries = [user(), assistant(), toolResult(), toolResult(), otherCustomMessage(), paused(false)];
  assert.equal(countModelTurnsSinceNudge(entries), 1);
});

test("an injected rules message resets the count", () => {
  const entries = [assistant(), assistant(), nudge(), assistant()];
  assert.equal(countModelTurnsSinceNudge(entries), 1);
  assert.equal(countModelTurnsSinceNudge([assistant(), nudge()]), 0);
});

test("the most recent rules message wins as the marker", () => {
  const entries = [assistant(), nudge(), assistant(), nudge(), assistant(), assistant()];
  assert.equal(countModelTurnsSinceNudge(entries), 2);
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

test("countNudgeMessages counts only injected rules messages", () => {
  assert.equal(countNudgeMessages([]), 0);
  assert.equal(countNudgeMessages([user(), assistant(), otherCustomMessage()]), 0);
  assert.equal(countNudgeMessages([nudge(), user(), nudge()]), 2);
});

test("readNudgePausedFlag reads the latest pause flag, defaulting to active", () => {
  assert.equal(readNudgePausedFlag({ getEntries: () => [] }), false);
  assert.equal(readNudgePausedFlag({ getEntries: () => [paused(true)] }), true);
  assert.equal(readNudgePausedFlag({ getEntries: () => [paused(true), paused(false)] }), false);
  assert.equal(readNudgePausedFlag({ getEntries: () => [paused(true), otherCustomMessage()] }), true);
  assert.equal(readNudgePausedFlag({}), false);
  assert.equal(readNudgePausedFlag(undefined), false);
});
