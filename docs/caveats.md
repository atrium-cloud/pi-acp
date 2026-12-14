# Caveats

Known gaps that are not on the roadmap, each with the reason it stays open. Verified against Pi 1.10.0 and ACP SDK 2.15.0 on 2026-12-14.

## MCP startup status

Pi connects a session's MCP servers after `session_start` and reports a server that failed to connect once, through `ctx.ui.notify`, after the startup connections settle. The client is told in band only through the experimental `notice` update, which ACP v1 allows only for a client that advertises `session.notices`; any other client is not told, and the session proceeds without that server's tools. Pi's own diagnostics stay available through the `/mcp` command it advertises, whose output arrives as a `notify` too. The first prompt waits up to 10 s for servers whose tools are declared directly, which every client-supplied server is; a user's `mcp.json` servers, behind `codemode` by default, are not waited for. A server still connecting after the wait gets a second `notify`, and its tools appear once it connects.

## MCP servers from the user's own Pi configuration

Pi reads `~/.pi/agent/mcp.json` in every session, RPC mode included, so a user's own servers connect into every pi-acp session alongside the ones the client sent. A `.pi/mcp.json` in the cwd needs project trust (see below). An `mcp.json` entry with the same name as a client-supplied server takes precedence, and names are compared as Pi's tool namespaces, so one differing only in `-` against `_` also overrides. Nothing reports the override at startup; only the `/mcp` status lists it. The adapter does not disable Pi's file-configured servers: which servers a Pi install loads is Pi's own configuration, and `"extensions": ["-builtin:mcp"]` in Pi's settings, or Pi's `--no-mcp`, turns the built-in support off entirely, client servers included.

## MCP OAuth sign-in

Pi authenticates an HTTP server without an `Authorization` header through OAuth when the server answers 401. Outside its own terminal UI, `/mcp login` opens a browser on the Pi host and then waits on an `input` dialog, which the adapter answers `cancelled` like every other interactive dialog, so the sign-in never completes. `pi mcp login` sees only file-configured servers, not the ones a client sent. A client-supplied HTTP server therefore has to carry its credentials in `headers`.

## MCP server environment

Pi spawns a stdio server with the whole Pi process environment plus the entry's own `env`, so every client-supplied server sees everything Pi itself sees. Each server's `env` reaches only its own subprocess, and the adapter deletes its `PI_ACP_MCP_SERVERS` payload from the environment before any server starts, which is what keeps one server's headers and env out of another's subprocess. The safe-list environment the adapter's own client used to give each server is gone with that client.

## Extension notifications need client notice support

`ctx.ui.notify` from an extension arrives as an `extension_ui_request`, is logged to stderr, and reaches the client only as a `notice`, which ACP v1 allows only for a client that advertises `session.notices`. It is not forwarded as `agent_message_chunk`, so for any other client an informational extension command ends as an empty `end_turn`. Forwarding it as agent text would change every session's output, not only command prompts, so it stays off.

## Built-in extension commands are advertised

Pi loads its built-in extensions in RPC mode, and `get_commands` lists their commands (`/mcp`, `/llama`), so they reach the client's command menu. `PI_ACP_HIDE_COMMANDS` (a comma-separated list of names) leaves named commands out of `available_commands_update`; a client that sends a hidden command anyway still runs it. Disabling the extension itself is Pi's own setting (`"extensions": ["-builtin:llama.cpp"]`), which the adapter does not touch.

## Project-local Pi resources need a prior trust decision

Pi loads a cwd's `.pi/` resources (settings, `mcp.json`, extensions, skills, prompt templates, themes, system prompt files) only for a trusted project, and its RPC mode never asks: without a saved decision in `<agent-dir>/trust.json`, or an answer from one of the user's own extensions, it follows `defaultProjectTrust` (`ask`, the default, skips them). The adapter passes no `--approve`, so a project never trusted from Pi's own UI runs without its `.pi/` resources, silently. ACP v1 has no prompt to map the decision onto.

## Extension commands that replace the session

An extension command whose handler calls `ctx.newSession`, `switchSession` or `fork` rebinds the session inside the Pi subprocess; the adapter's session id no longer matches Pi's. One that calls `navigateTree` keeps the session but moves it to another branch, which the adapter does not report to the client. Interactive extension commands run with every dialog auto-cancelled. There is no metadata to detect either kind ahead of time, so they are not filtered.

## Nested tool calls

A tool that calls other tools through Pi's `ctx.executeTool` (the `codemode` tool, when a Pi setting, a user's `mcp.json`, or a client-supplied MCP tool with a parameter name providers reject activates it) emits nested `tool_execution_*` events with ids of the form `<parent>/<n>` and a `parentToolCallId`. ACP v1 has no parent field, so a client sees them as flat sibling tool calls, and since Pi keeps nested calls only as a bounded `nestedCalls` record on the parent's result, with no entries or results of their own, `session/load` replays the parent call only. The permission gate prompts for a nested mutating or MCP call as for a top-level one, never for the orchestrating tool itself.

Since Pi 1.9.0 a client-supplied server can bring this on. A tool with a parameter name outside letters, digits, `_`, `.` and `-` (such as `$vectorSearch`) is kept out of the model's tool declarations, since declaring it would fail every request. Pi activates `codemode` for the session, the model calls the tool from a script, and Pi reports the tool once at startup through `ctx.ui.notify`. The server's other tools stay declared directly.

## Steered prompts are matched to Pi's messages by queue position

On ACP v2 a prompt sent during a turn goes to Pi's `steer`, and its response carries the Pi entry id of the user message it becomes. Pi's `steer` ack returns no id, and the landed user message names no queued entry, so the adapter tracks ownership itself: it mirrors Pi's steering and follow-up queues from `queue_update` events and takes the entry removed just before a user message as that message. A message an extension queued with `pi.sendUserMessage` is recognized as foreign and answers no ACP prompt.

One window stays open. An entry that joins the queue while an ACP steer is unacked is taken as that steer's; where two join in that window, the one whose text equals the prompt wins. A prompt whose text Pi expands (a skill or prompt template) loses that tiebreak, so an extension message queued in the same instant can be taken for it. The adapter carries this until Pi's `steer` returns an id that the landed message repeats.

## Background exit messages can be cleared from Pi's queue

When a background shell process ends during a run, the message that tells the agent is steered into Pi's queue. On ACP v2 the adapter sends Pi's `clear_queue` when a cancel or the end of a run takes back steered prompts, and that drops the exit message too.

- The agent is not told that the process ended.
- The client still gets the exit as a `terminal_update` with `exitStatus`, from the session entry the extension wrote first.
- `bash_list` shows the process's final state.
- Pi's queue holds no ids, so the adapter cannot clear only its own prompts.

## Warm spare sessions start early

With `PI_ACP_WARM_SPARE_MAX_AGE_MS` set, a `session/new` that matches the spare's cwd and MCP servers gets a Pi subprocess started up to that long before. Until it is taken or reaches that age, the spare is one more Pi subprocess (about 135 MB resident) with its MCP servers connected. Its session header timestamp is the spare's start, and Pi's settings, `AGENTS.md`, skills and prompt templates are as Pi read them then; only the models and thinking levels are re-read at the take. There is one spare, refilled after a prompt with that session's cwd and MCP servers, so a host that alternates between cwds mostly misses it. A spare that is never taken leaves no session file, since Pi writes the file on the first prompt.


## Idle sessions stop their Pi subprocess

With `PI_ACP_IDLE_TIMEOUT_MS` set, a session with no request in flight for that long has its Pi subprocess stopped, and its next prompt, config change or `session/load` relaunches one on the same session; a `session/resume` answers from what the adapter kept and relaunches nothing. The first such request pays a cold start. While the subprocess is stopped, extension background work stops and the session's MCP servers are disconnected; the woken subprocess connects them again, and a server that fails to connect is reported again on each wake. Pi's prompt cache warming between runs (`cacheWarming: "idle"`, the default since Pi 1.5.1) stops with the subprocess. A woken Pi re-reads its settings, `AGENTS.md`, skills, prompt templates and models, so commands or options that changed meanwhile reach the client as `available_commands_update` or `config_option_update`. Where the woken Pi's model, thinking level or session name differs from the session's, the adapter re-applies it, and `allow_always` grants live in the adapter, so they are kept. A session woken before its first prompt is filed under the wake's timestamp, not its creation's. A session with a running background shell process is never stopped, since stopping its Pi would stop the process.

A launch env request stops every session's Pi subprocess the same way, each once no request is in flight and no background shell process runs, whether or not `PI_ACP_IDLE_TIMEOUT_MS` is set.

## Subagents run as Pi subprocesses of their own

Each subagent is one more Pi subprocess (about 135 MB resident) that stays up, idle, after its turn so the agent can message it again; `PI_ACP_IDLE_TIMEOUT_MS` stops an idle one like any session, unless a background shell process of its own still runs, and closing the session stops them all. `PI_ACP_SUBAGENT_LIMIT` bounds how many run at once per session, and the number a session starts over its life is unbounded.

A subagent has the session's tools, MCP servers and permission prompts and no subagent tools of its own, so delegation is one level deep. A Pi extension installed in the user's agent directory loads in a subagent as in any Pi, including one that adds its own delegation tool.

The agent can also run `pi` from the shell tool. That goes through the permission prompt like any command, and a Pi started that way runs outside the adapter: its tools are unprompted, its cost is uncounted and the client sees only the command's output.

## Subagent results and the client's view

A finished subagent's result reaches the agent as a message that starts a turn when the agent is idle. A client that advertises the ACP `subagents` capability receives that turn with no prompt pending. A client without it has its `session/prompt` kept open until the session's subagents and their result turns are done, so it accepts no new prompt meanwhile; cancelling answers the prompt and stops the subagents.

A result the agent takes with `wait_subagent` is a tool result, which leaves no result message in the session, so a `session/load` replays that subagent's own history and no reply from it. A subagent's replayed history is its stored branch in full, while the session's own replay follows Pi's compacted view; a `start_subagent` call compacted out of the session replays without its subagent.

With a client that names its own sessions (`PI_ACP_MANUAL_SESSION_TITLES`), the adapter still names each subagent's Pi session with its title, since that stored name is how a session opened again lists its subagents.
