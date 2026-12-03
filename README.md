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

1. **Auto-rename** — after the first settled turn (and optionally on a schedule), generates a session title in `context: latest action` format and sets it via `pi.setSessionName`. The rename is an out-of-band model call that reuses the live context as a prefix-cache hit, so it's cheap on a local server. Toggle per session with `/auto-rename`.
2. **Rules nudge** — re-injects your standing rules at the start of the first user turn and every Nth turn, so long conversations don't drift from rules stated in the leading system prompt. Active by default; toggle per session with `/nudge`.
3. **Session launcher** — `/open-session` starts a new session (here or in a directory you type), opens an existing session, or deletes the current session and starts fresh. `/close-session` closes pi, deleting the current session first if it has a conversation.

## Why

Pi's session handling leaves a few gaps this plugin fills:

- **Sessions are nameless.** Pi gives sessions auto-generated filenames. Auto-rename gives every session a `context: latest action` title that tracks the conversation as it moves to new topics.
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

The rebuild reuses the model's **live context**: the whole conversation is the prefix and only the trailing instruction is new input, so it's a prefix-cache hit (fully realized on a local OpenAI-compatible server with a persistent KV cache; a cache-read discount on cloud providers). The name uses the `context: latest action` format; when a name already exists, the model refines it rather than inventing one.

An in-flight rename is aborted by a new user message, a restart, or a model change.

- **`/auto-rename`** toggles the feature per session (it flips pause/resume; no arguments). State is stored as a per-session custom entry, so it survives restarts and `pi --resume`, is never sent to the LLM, and is readable after compaction. While paused, the footer shows `auto-rename: off`; while a rename is in flight it shows `auto-rename: renaming…`.

Best-effort: failures are silent.

### Rules nudge

Standing rules stated in the leading system prompt fall out of the model's attention as tool output accumulates. This module re-states them at the start of the first user turn (if `nudge.runOnFirstMessage` is on) and at the start of every Nth user turn (`nudge.everyNTurns`).

- On `before_agent_start` — once per run, after input handling, and only for real user turns (runs started by custom messages are skipped) — the handler returns a hidden `custom_message` with the rules text when the current user turn (compaction-aware, 1-based, counting the prompt that started the run) is the first turn or a multiple of N. Pi has not appended that prompt when the hook fires, so the stored user-message count is one short of the turn number and the module adds it back: an injected turn lands on 1, N, 2N, 3N, ...
- The message rides in the **same run** as the user's real prompt: the model reads it as standing context and responds once, to the real prompt. It never gets its own response turn.
- `display: false` hides it from the TUI. The entry persists in the session file and participates in compaction like any other message; once compacted away, the next scheduled turn simply re-injects.

**Rules text resolution** (precedence order):

1. `nudge.overrideRulesFile` — a file looked up in the **current working directory** (a project-local override). If it exists and is non-empty, it wins. Read at injection time, so a new file is picked up without a reload; while in effect the status pill shows `nudge: <filename>`.
2. `nudge.rulesFile` — a fixed path (a leading `~` expands to the home directory), read at injection time so edits apply without a reload.
3. `nudge.rulesFallback` — inline rules text, used when the above are empty or unreadable.

If all three are empty, no injection happens.

- **`/nudge`** toggles the feature per session (`on` / `off` / `status`; no argument flips). The nudge is **active by default**. State is stored as a per-session custom entry (survives restarts and session switches, never sent to the LLM).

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
    "everyNTurns": 10,
    "runOnFirstMessage": true,
    "preamble": "[Automatic reminder — no reply needed; just apply these standing rules to the current task.]",
    "overrideRulesFile": "",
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

- `nudge.everyNTurns` — re-inject the rules at the start of every Nth user turn, counting from 1 on the first prompt of the session (turns counted from the compaction-aware branch, so the cycle continues across compactions). With `runOnFirstMessage: true` and `everyNTurns: 10`, injections land on turns 1, 10, 20, 30, ... `0` (or negative) disables the periodic re-injection. Default `10`.
- `nudge.runOnFirstMessage` — also inject the rules on the very first user message of the session. Useful when the rules aren't already in the system prompt. Default `true`.
- `nudge.preamble` — text prepended to the rules in the injected message. Default is the built-in reminder preamble (`[Automatic reminder — no reply needed; ...]`); set `""` to send the rules bare.
- `nudge.overrideRulesFile` — a **project-local** override: if a file with this name exists in the current working directory and is non-empty, it is used as the rules (highest precedence). Looked up at injection time. Empty = disabled. Default `""`.
- `nudge.rulesFile` — path to a rules file (a leading `~` expands to the home directory), read at injection time. Takes precedence over `rulesFallback`. Default `""`.
- `nudge.rulesFallback` — inline rules text, used when `overrideRulesFile` and `rulesFile` are empty, missing, or unreadable. With all three empty, no injection happens. Default `""`.

## File layout

```
pi-context-plugin/
├── src/
│   ├── index.ts          # entry point, registers all features (order matters)
│   ├── auto-rename.ts    # session auto-rename: out-of-band retitle + /auto-rename + per-session state
│   ├── provider-call.ts  # shared wire helpers: wireApi / modelKey / requestHeaders / cached-token extraction
│   ├── rules-nudge/      # periodic re-injection of standing rules (before_agent_start)
│   │   ├── index.ts      #   the hook, the /nudge command, the status pill
│   │   ├── entries.ts    #   session-entry counting (user-turn numbering, pause flag). No plugin imports, so it is testable
│   │   └── rules.ts      #   rules text resolution and the source label shown in the notice. No plugin imports
│   ├── open-session/     # /open-session + /close-session: session launcher (new here / new in dir / open existing / delete+new / close)
│   │   ├── index.ts      #   re-exports the commands + empty-session cleanup
│   │   ├── command.ts    #   /open-session + /close-session commands + session_shutdown cleanup
│   │   ├── pickers.ts    #   action / path / session / delete pickers
│   │   ├── scan.ts       #   session scanning, grouping, date formatting, last-reply preview + label
│   │   └── ui.ts         #   GroupedList, Panel, WithHeader
│   ├── prompts.ts        # prompt builders (rename instruction + rules reminder preamble)
│   ├── settings.ts       # config: autorename + nudge namespaces, migration, scaffolding
│   └── status.ts         # footer status pills (themed setStatus) + guarded notify
├── test/                 # node --test suites for the leaf modules above
│   ├── entries.test.ts   #   user-turn numbering, pause flag
│   └── rules.test.ts     #   resolution precedence, ~ expansion, source labels
├── package.json
└── README.md
```

## Tests

```sh
npm test
```

`npm test` runs `node --test "test/*.test.ts"`. No dependencies and no build step: Node runs the TypeScript sources directly through its own type stripping, so use Node 22.18 or newer.

This is why `src/rules-nudge/entries.ts` and `src/rules-nudge/rules.ts` import nothing of their own. Keep them free of plugin imports and they stay testable. Pi loads the extension through Bun, which resolves the `.js` import specifiers to their `.ts` files, and the tests run the same sources through Node. Neither path needs a build step.
