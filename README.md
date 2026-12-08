# pi-context-plugin

Session auto-rename, standing-rules re-injection, and a session launcher for [pi](https://github.com/badlogic/pi-mono).

## Usage

Install from git:

```bash
pi install git:github.com/yusrmuttaqien/pi-context-plugin
```

Or clone and run directly:

```bash
git clone <repo>
cd pi-context-plugin
pi --extension ./src/index.ts
```

Configuration lives in `~/.pi/agent/pi-context-plugin-config.json` (override with `PI_CONTEXT_PLUGIN_CONFIG_PATH`). It is created on first load with the full default block; missing keys are filled in, existing values are preserved, and old flat/`autoname`/`nudge`-`rules` keys are migrated automatically. See [Configuration](#configuration).

## What it does

Three features:

1. **Auto-rename** — after the first settled turn (and optionally on a schedule), generates a plain umbrella title for the session, one noun phrase with no colon and no label, and sets it via `pi.setSessionName`. The rename is an out-of-band model call that reuses the live context as a prefix-cache hit, so it's cheap on a local server. Toggle per session with `/auto-rename`.
2. **Rules nudge** — re-injects your standing rules at the start of the first user turn and every Nth turn, so long conversations don't drift from rules stated in the leading system prompt. Active by default; toggle per session with `/nudge`.
3. **Session launcher** — `/open-session` starts a new session (here or in a directory you type), opens an existing session, or deletes the current session and starts fresh. `/close-session` closes pi, deleting the current session first if it has a conversation.

## Why

Pi's session handling leaves a few gaps this plugin fills:

- **Sessions are nameless.** Pi gives sessions auto-generated filenames. Auto-rename gives every session an umbrella title, one noun phrase, and rewrites it as the conversation moves to new work.
- **No single session manager.** There's no one command to start a session in a chosen directory, switch to an existing one, or delete the current one. `/open-session` is that unified launcher, and `/close-session` closes pi (optionally deleting the session first).
- **Rules fall out of attention.** Rules stated in the leading system prompt lose weight as tool output accumulates over a long conversation. The rules nudge re-states them periodically, riding in the same run as the real prompt.

## How it works

### Auto-rename

At a configured boundary — after the first settled turn (if `autorename.runAfterFirstTurn` is on) and/or every `autorename.refreshTurns` settled turns — the plugin fires an **out-of-band** rename: a separate, fire-and-forget model call that never touches the live session, so there is nothing to hide or clean up.

How the request is built:

- On each real turn, the plugin captures the **entire live request body** (system, tools, thinking fields, `max_tokens`, `stream`, …) and the leaf entry id at request time — i.e. before this turn's reply.
- At the boundary, it sends that captured body **verbatim**, swapping only the messages for the rebuilt conversation (Pi's own converter, `buildSessionContext` + `convertToLlm`, up to that captured leaf) plus a single naming instruction. Because every other field matches the live request, the server's prefix-cache key is the same, so the shared history is a full cache hit and only the appended instruction is new input.
- The request goes through Pi's model registry (`registry.streamSimple`, with a `completeSimple` fallback on older Pi builds) using request-time auth — the same path a real turn uses.
- The model is told to reply with only `{"name": "…"}`; the name is parsed (tolerating a code fence or stray prose) and set via `pi.setSessionName()`.

The rebuild reuses the model's **live context**: the whole conversation is the prefix and only the trailing instruction is new input, so it's a prefix-cache hit (fully realized on a local OpenAI-compatible server with a persistent KV cache; a cache-read discount on cloud providers). The name is one plain noun phrase, an umbrella title with no colon and no label prefix. The model rewrites it as the work moves, and refines an existing name rather than inventing one.

An in-flight rename is aborted by a new user message, a restart, or a model change.

- **`/auto-rename`** toggles the feature per session (it flips pause/resume; no arguments). State is stored as a per-session custom entry, so it survives restarts and `pi --resume`, is never sent to the LLM, and is readable after compaction. While paused, the footer shows `auto-rename: off`; while a rename is in flight it shows `auto-rename: renaming…`.

Best-effort: failures are silent.

### Rules nudge

Standing rules stated in the leading system prompt fall out of the model's attention as tool output accumulates. This module re-states them at the start of the first user turn (if `nudge.runOnFirstMessage` is on) and once N model turns have accumulated since the last injection (`nudge.everyNModelTurns`).

The unit is the **model turn**, which is one assistant response. A user prompt runs many model turns, and parallel tool calls inside one response count as one turn. So the counter measures how far the conversation has actually run, not how many times you pressed enter, and it carries across user prompts: a heavy prompt that takes ten model requests schedules the next injection on the following prompt.

- On `before_agent_start` — once per run, after input handling, and only for real user turns (runs started by custom messages are skipped) — the handler returns a hidden `custom_message` with the rules text when the current user turn is the first turn, or when `everyNModelTurns` or more assistant messages sit on the compaction-aware branch after the last injected rules message. The injected message is itself the marker, so injecting resets the count with no stored state, and the count survives `/reload`, a restart, and `pi --resume`. A compaction that drops the marker restarts the count over the retained range, so the nudge waits for another full N turns instead of firing right after compaction.
- Every injection notifies which files supplied the rules, by filename, in the order the text appears. A project override, a spliced global file, or an accidental fall back to `rulesFallback` is then visible from the chat:

  ```
  Rules nudge: applied rules from GLOBAL_RULES.md. Create NUDGE.md here to override (@global-rules@ inside keeps these rules).
  Rules nudge: applied rules from NUDGE.md + GLOBAL_RULES.md.
  Rules nudge: nothing injected. Ignored nudge.rulesFile: must end in .md.
  ```

  The `Create NUDGE.md here` hint appears on the first injection of a session only, and never while an override is already supplying the rules.
- The message rides in the **same run** as the user's real prompt: the model reads it as standing context and responds once, to the real prompt. It never gets its own response turn.
- `display: false` hides it from the TUI. The entry persists in the session file and participates in compaction like any other message. A compaction that drops it restarts the count over the retained range, so the nudge waits for another full N model turns.

**Rules text resolution** (two layers, highest first):

1. `nudge.overrideCWDRulesFile` (default `NUDGE.md`) — a file looked up in the **current working directory**. If it exists and is non-empty, it wins. Read at injection time, so a new file is picked up without a reload; while in effect the status pill shows `nudge: <filename>`.
2. `nudge.rulesFile` — a fixed path (a leading `~` expands to the home directory), read at injection time so edits apply without a reload.
3. `nudge.rulesFallback` — inline rules text, used when the above are empty or unreadable.

A project file that contains the string `@global-rules@` gets the layer-2 text spliced in at that spot, so a repo can add to the global rules instead of replacing them:

```md
# This repo only
Use pnpm, never npm.

@global-rules@
```

Every occurrence is replaced, and the spliced text is never scanned again, so writing the placeholder inside the global file keeps it literal. When there is no layer-2 text to splice, the notice says so.

`nudge.rulesFile` and `nudge.overrideCWDRulesFile` must end in `.md`, any letter case. A value that does not is ignored, and the notice reports which key was ignored rather than going quiet.

If every layer is empty, no injection happens.

- **`/nudge`** toggles the feature per session (`on` / `off` / `status`; no argument flips). The nudge is **active by default**. State is stored as a per-session custom entry (survives restarts and session switches, never sent to the LLM).
- **`/nudge status`** shows the state in force as a report above the editor:

  ```
  Rules nudge: active. Rules from GLOBAL_RULES.md.
  Next injection: in 7 model turns.
  No NUDGE.md here. Create one to override this directory (@global-rules@ inside keeps the global rules).
  ```

  The report is a widget, not a notification. A notification holds one line, and the newest call replaces the line before it, so a report sent that way loses its first line. If the widget surface is missing, only the state line is sent as a notification.

  With an override in effect, the first line names both files and the hint line is gone. Paused prints two lines and drops the rest. An ignored config value adds a `Warning:` line. `Next injection: on the first message.` shows while a session has not injected yet and `runOnFirstMessage` is on. `Next injection: now.` shows when the model-turn count has already reached `everyNModelTurns`. The report is removed at session start and after any `/nudge` toggle, so a line that is no longer true never stays on screen.

### `/open-session` — session launcher

`/open-session` is one entry point for session operations. It picks an action, asks **delete the old session?** (so you know what's coming), then acts:

- **New session here** — new chat in the current directory (like pi's `/new`).
- **New session in…** — new chat in a directory you type (live directory autocomplete in the TUI). The session file is created there and the runtime switches via `ctx.switchSession` with `cwdOverride`.
- **Open a session** — switch to an existing session, listed grouped by working directory (current directory first, newest first). Each row shows its id + date (toggle with `i`); empty sessions are dimmed. Press `d` to delete a listed session inline (y/n confirm).

The actual file removal happens in the post-switch `withSession` callback, after the new session is live. **Esc cancels the whole flow** at any step (action picker, path input, list, or delete prompt) — it's never "No, keep it"; the delete prompt has an explicit "No, keep it" for that.

**Empty sessions.** A session is "empty" when it has no user/assistant messages. Pi only writes a file once such a message exists, but the "new in directory" flow writes a header-only file up front (so the switch can derive the cwd). Empty sessions skip the delete prompt, and a `session_shutdown` cleanup removes any header-only file so throwaway sessions leave no trace on disk.

**Arguments:** `/open-session` (picker) · `/open-session new` or `/open-session here` (new here) · `/open-session open` (open existing) · `/open-session new <path>` (new in `<path>`).

### `/close-session` — close pi

`/close-session` closes pi, deleting the current session first if it has a conversation. It reuses the `/open-session` delete logic: an empty session (no user/assistant messages) has nothing to delete, so the prompt is skipped; a session with a conversation shows the delete dialog first. Esc cancels without closing.

## Slash commands

| Command | Subcommands / args | What each does |
|---|---|---|
| `/auto-rename` | *(none)* | toggle pause/resume |
| `/nudge` | `on` · `off` · `status` · *(none)* | enable · disable · show state · toggle |
| `/open-session` | `new`/`here` · `open` · `new <path>` · *(none)* | new here · open existing · new in dir · action picker |
| `/close-session` | *(none)* | close pi, deleting the session first if it has a conversation |

`/nudge` and `/open-session` have true subcommands (a keyword switches behavior); `/auto-rename` and `/close-session` take no args. (`/compact` is pi's built-in, not registered here.)

## Configuration

`~/.pi/agent/pi-context-plugin-config.json` (override with `PI_CONTEXT_PLUGIN_CONFIG_PATH`), created on first load. Settings are namespaced by feature. Old flat keys (`autonameSystemPromptPrefix`, `autonameRefreshTurns`) and the old `autoname` / `nudge.rules` keys are migrated into this structure automatically; the removed compaction keys are dropped.

```json
{
  "autorename": {
    "runAfterFirstTurn": true,
    "refreshTurns": 5,
    "debug": false
  },
  "nudge": {
    "everyNModelTurns": 10,
    "runOnFirstMessage": true,
    "preamble": "[Automatic reminder — no reply needed; just apply these standing rules to the current task.]",
    "overrideCWDRulesFile": "NUDGE.md",
    "rulesFallback": "",
    "rulesFile": ""
  }
}
```

### `autorename`

- `autorename.runAfterFirstTurn` — rename after the first settled turn, in addition to the periodic schedule. Default `true`.
- `autorename.refreshTurns` — re-evaluate the session title every N settled turns. `0` = no periodic re-rename (only the first-turn rename, if enabled). Default `5`.
- `autorename.debug` — show a per-request breakdown of each rename (prefill / think / respond tokens, finish reason, wall time) as a notification. Default `false`.

### `nudge`

- `nudge.everyNModelTurns` — re-inject the rules once N model turns (assistant responses) have run since the last injected rules message. The count is read from the compaction-aware branch, so it survives reloads and resumes, and one heavy prompt can schedule the next injection by itself. Minimum `1`, a lower value falls back to the default; use a large value to disable the periodic re-injection. Default `10`. The old `everyNTurns` key counted user turns; its value is not carried over, because the unit changed.
- `nudge.runOnFirstMessage` — also inject the rules on the very first user message of the session. Useful when the rules aren't already in the system prompt. Default `true`.
- `nudge.preamble` — text prepended to the rules in the injected message. Default is the built-in reminder preamble (`[Automatic reminder — no reply needed; ...]`); set `""` to send the rules bare.
- `nudge.overrideCWDRulesFile` — filename of the **project-local** override, looked up in the current working directory at injection time. A non-empty file there is used as the rules (highest precedence). Write `@global-rules@` inside it to pull in the `rulesFile` text at that spot. Must end in `.md`. Empty = disabled. Default `"NUDGE.md"`. The old `overrideRulesFile` key is the same setting under a clearer name, so its value carries over.
- `nudge.rulesFile` — path to a rules file (a leading `~` expands to the home directory), read at injection time. Takes precedence over `rulesFallback`, and supplies the text that `@global-rules@` expands to. Must end in `.md`. Default `""`.
- `nudge.rulesFallback` — inline rules text, used when `overrideCWDRulesFile` and `rulesFile` are empty, missing, unreadable, or rejected for not ending in `.md`. With all layers empty, no injection happens. Default `""`.

## File layout

```
pi-context-plugin/
├── src/
│   ├── index.ts          # entry point, registers all features (order matters)
│   ├── auto-rename.ts    # session auto-rename: out-of-band retitle + /auto-rename + per-session state
│   ├── provider-call.ts  # shared wire helpers: wireApi / modelKey / requestHeaders / cached-token extraction
│   ├── rules-nudge/      # periodic re-injection of standing rules (before_agent_start)
│   │   ├── index.ts      #   the hook, the /nudge command, the status pill, the /nudge status report
│   │   ├── entries.ts    #   session-entry counting (model turns since the last injection). No plugin imports, so it is testable
│   │   └── rules.ts      #   rules text resolution, the @global-rules@ splice, and the notice text. No plugin imports
│   ├── open-session/     # /open-session + /close-session: session launcher (new here / new in dir / open existing / delete+new / close)
│   │   ├── index.ts      #   re-exports the commands + empty-session cleanup
│   │   ├── command.ts    #   /open-session + /close-session commands + session_shutdown cleanup
│   │   ├── pickers.ts    #   action / path / session / delete pickers
│   │   ├── scan.ts       #   session scanning, grouping, date formatting, last-reply preview + label
│   │   └── ui.ts         #   GroupedList, Panel, WithHeader
│   ├── prompts.ts        # prompt builders (rename instruction + rules reminder preamble)
│   ├── settings/         # config: autorename + nudge namespaces
│   │   ├── index.ts      #   the config file: path, load, scaffold (reads pi's agent dir)
│   │   └── normalize.ts  #   value rules, defaults, key migrations. No imports, so it is testable
│   └── status.ts         # footer status pills (themed setStatus), guarded report surface, guarded notify
├── test/                 # node --test suites for the leaf modules above
│   ├── entries.test.ts   #   model-turn counting, user-turn numbering, first-injection check, pause flag
│   ├── rules.test.ts     #   resolution precedence, ~ expansion, the splice, .md rejection, notice strings
│   ├── settings.test.ts  #   defaults, old-key migration, wrong-type fallback
│   └── status.test.ts    #   report surface: writes all lines, falls back when absent
├── package.json
└── README.md
```

## Tests

```sh
npm test
```

`npm test` runs `node --test "test/*.test.ts"`. No dependencies and no build step: Node runs the TypeScript sources directly through its own type stripping, so use Node 22.18 or newer.

This is why `src/rules-nudge/entries.ts`, `src/rules-nudge/rules.ts`, and `src/settings/normalize.ts` import nothing of their own. `src/status.ts` follows the same rule in a weaker form: its only pi import is `import type`, which Node erases, so it is testable too. Keep these files free of runtime plugin imports and they stay testable. Pi loads the extension through Bun, which resolves the `.js` import specifiers to their `.ts` files, and the tests run the same sources through Node. Neither path needs a build step.
