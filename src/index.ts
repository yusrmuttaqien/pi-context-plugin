/**
 * pi-context-plugin entry point.
 *
 * Registers:
 * - /open-session (src/open-session): session launcher — switch to an
 *   existing session, start a new one (here or in another directory), or
 *   delete the current session and start fresh
 * - /close-session (src/open-session): close pi, deleting the current session
 *   first if it has a conversation
 * - empty-session cleanup (src/open-session): removes empty sessions
 * - auto-rename (src/auto-rename): ghost-forced session naming via
 *   set_session_name tool + agent_before_settle injection/removal
 * - rules-nudge (src/rules-nudge): re-injects standing rules on the first
 *   user turn and once N model turns run since the last injection (hidden
 *   custom_message, before_agent_start)
 *
 * Usage:
 *   pi --extension ./src/index.ts
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerOpenSession, registerCloseSession, registerEmptySessionCleanup } from "./open-session";
import { scaffoldSettings } from "./settings";
import { registerAutoRename } from "./auto-rename";
import { registerRulesNudge } from "./rules-nudge";

export default function (pi: ExtensionAPI) {
	scaffoldSettings();
	registerOpenSession(pi);
	registerCloseSession(pi);
	registerEmptySessionCleanup(pi);
	registerAutoRename(pi);
	registerRulesNudge(pi);
}
