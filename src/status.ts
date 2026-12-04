/**
 * Footer status pills for the plugin's features.
 *
 * `ctx.ui.setStatus` takes a plain string; we wrap the label in theme colors
 * (bold foreground on a subtle background) so it reads as a badge, matching
 * pi-prefix-cache-compaction's footer style. Every call is guarded so a Pi
 * build without themes or a TUI (print/RPC mode) never affects behavior.
 */

import type { Theme, ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";

/** A status pill tone. */
export type PillTone = "busy" | "off";

const STYLE: Record<PillTone, { fg: ThemeColor; bg: ThemeBg }> = {
	// Active/in-progress (e.g. a rename round in flight): stands out.
	busy: { fg: "accent", bg: "toolPendingBg" },
	// Quiet/paused (e.g. a feature toggled off): muted.
	off: { fg: "muted", bg: "toolPendingBg" },
};

/** The `ctx.ui` surface we touch (a structural subset of pi's ExtensionContext). */
export type UICtx = {
	ui: {
		readonly theme?: Theme;
		setStatus: (key: string, text: string | undefined) => void;
		notify?: (message: string, type?: "info" | "warning" | "error") => void;
		setWidget?: (key: string, lines: string[] | undefined) => void;
	};
	/** Current working directory (used to look up project-local override files). */
	cwd: string;
};

/** Set a themed status pill under `key`. */
export function setPill(ctx: UICtx, key: string, tone: PillTone, text: string): void {
	try {
		const theme = ctx.ui.theme;
		const s = STYLE[tone];
		const label = ` ${text} `;
		const pill = theme
			? theme.bg(s.bg, theme.bold(theme.fg(s.fg, label)))
			: label;
		ctx.ui.setStatus(key, pill);
	} catch {
		// decoration only
	}
}

/** Clear the status pill under `key`. */
export function clearPill(ctx: UICtx, key: string): void {
	try {
		ctx.ui.setStatus(key, undefined);
	} catch {
		// decoration only
	}
}

/**
 * Show a multi-line report above the editor. A notification holds one line, and
 * the newest call replaces the line before it, so a report with several parts
 * cannot be sent as several notifications. Returns false when the surface is
 * unavailable, so the caller can fall back to a single notification.
 */
export function showReport(ctx: UICtx, key: string, lines: string[]): boolean {
	try {
		if (!ctx.ui.setWidget || !lines.length) return false;
		ctx.ui.setWidget(key, lines);
		return true;
	} catch {
		return false;
	}
}

/** Remove the report shown under `key`. */
export function clearReport(ctx: UICtx, key: string): void {
	try {
		ctx.ui.setWidget?.(key, undefined);
	} catch {
		// decoration only
	}
}

/** Show a UI notification (guarded; safe on a stale or TUI-less ctx). */
export function notify(
	ctx: UICtx,
	message: string,
	type: "info" | "warning" | "error" = "info",
): void {
	try {
		ctx.ui.notify?.(message, type);
	} catch {
		// decoration only
	}
}
