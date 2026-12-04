/**
 * Unit tests for the guarded UI surfaces.
 *
 * Run with `npm test`. The module under test imports only types from pi, which
 * Node erases, so these run with plain Node and pi absent. The fake contexts
 * below stand in for a TUI with a report surface, and one without it.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { clearReport, showReport } from "../src/status.ts";

/** A context that exposes setWidget, and records what it was given. */
function withWidget(): { ctx: any; calls: Array<{ key: string; lines: string[] | undefined }> } {
	const calls: Array<{ key: string; lines: string[] | undefined }> = [];
	const ctx = {
		cwd: "/repo",
		ui: {
			setStatus: () => {},
			setWidget: (key: string, lines: string[] | undefined) => {
				calls.push({ key, lines });
			},
		},
	};
	return { ctx, calls };
}

/** A context with a status surface only, as a TUI-less mode presents itself. */
function withoutWidget() {
	return { cwd: "/repo", ui: { setStatus: () => {} } };
}

test("showReport writes every line to the report surface", () => {
	const { ctx, calls } = withWidget();
	const ok = showReport(ctx, "nudge", ["Rules nudge: active.", "Next injection: now."]);
	assert.equal(ok, true);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].key, "nudge");
	assert.deepEqual(calls[0].lines, ["Rules nudge: active.", "Next injection: now."]);
});

test("showReport reports failure when the surface is absent", () => {
	assert.equal(showReport(withoutWidget(), "nudge", ["Rules nudge: active."]), false);
});

test("showReport reports failure when there is nothing to show", () => {
	const { ctx, calls } = withWidget();
	assert.equal(showReport(ctx, "nudge", []), false);
	assert.equal(calls.length, 0);
});

test("showReport reports failure when the surface throws", () => {
	const ctx = {
		cwd: "/repo",
		ui: {
			setStatus: () => {},
			setWidget: () => {
				throw new Error("no widget in this mode");
			},
		},
	};
	assert.equal(showReport(ctx, "nudge", ["Rules nudge: active."]), false);
});

test("clearReport clears the surface, and a missing surface is not an error", () => {
	const { ctx, calls } = withWidget();
	clearReport(ctx, "nudge");
	assert.deepEqual(calls, [{ key: "nudge", lines: undefined }]);
	assert.equal(clearReport(withoutWidget(), "nudge"), undefined);
});
