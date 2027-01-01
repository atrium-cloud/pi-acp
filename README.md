# pi-acp

`pi-acp` is an [Agent Client Protocol](https://agentclientprotocol.com/) v1 adapter for [Pi Agent](https://pi.dev). It uses Pi's [RPC Mode](https://pi.dev/docs/latest/rpc) and presents an ACP surface that is compliant with the latest stable ACP v1 schema.

## Requirements

- Node 22.19 or newer, the same requirement as Pi Agent.
- An installed and configured Pi Agent, named by `PI_ACP_PI_BIN` (the path to its `pi` executable). From a checkout, Pi is a dependency of this package and is launched directly when `PI_ACP_PI_BIN` is unset.

The release is a single executable, `pi-acp`; put it on PATH or point your ACP client at it. On Windows run it as `node pi-acp`.

## Environment

- `PI_ACP_PI_BIN`: the `pi` executable to launch; unset from a checkout.
- `PI_ACP_RPC_TIMEOUT_MS`: bound on each Pi RPC round-trip; default 30000.
- `PI_ACP_HIDE_COMMANDS`: comma-separated command names to leave out of the advertised slash commands, for example `llama`.
- `PI_ACP_HIDE_PROVIDERS`: comma-separated Pi provider ids whose models are left out of the model option, for example `opencode`; a launch env request replaces the list.
- `PI_ACP_PROVIDER_MODELS`: a JSON object mapping Pi provider ids to the model ids each one offers, for example `{"opencode":["glm-5.3","kimi-k2.6"]}`; a listed provider's models in the model option are those ids plus the session's current model, and a launch env request sets or unsets it like any other variable.
- `PI_ACP_PROVIDERS`: a JSON object mapping provider ids to the config Pi's `registerProvider` takes, for providers Pi does not ship; name the key's variable in `apiKey`, as in `$GATEWAY_API_KEY`; a launch env request sets or unsets it for each Pi launched afterward, so a session whose model it drops reopens on Pi's default model.
    - Each request of a turn to a provider declared as `roam` carries `Roam-Turn-Started-At`, the Unix milliseconds at which the turn began; a subagent's requests carry the start of the turn that prompted it, and a request outside a turn, such as `/compact`, carries none.
    - Every request to a provider declared as `roam` carries `Roam-Session-Id`, Pi's id of the session it belongs to; a subagent's requests carry the subagent's own.
    - A model declared under `roam` with `type` `classifier` and `api` `roam-decisions` is one of Pi's decision models, answered at `/decisions` under the provider's `baseUrl`; it takes `bool` and `choice` questions, and the answer given has probability 1.
- `PI_ACP_MANUAL_SESSION_TITLES`: set to `1`, pi-acp leaves an unnamed session unnamed and lists it with a `null` title, so only `/name` or a Pi extension names a session; unset, pi-acp names an unnamed session from the first line of its first prompt; a launch env request sets or unsets it like any other variable.
- `PI_ACP_WARM_SPARE_MAX_AGE_MS`: keeps one Pi subprocess started ahead for the next `session/new` with the same cwd and MCP servers, stopped at this age; off when unset.
- `PI_ACP_IDLE_TIMEOUT_MS`: stops a session's Pi subprocess once the session has had no request in flight for this long, and relaunches it on the session's next prompt, config change or load; off when unset.
- `PI_ACP_SUBAGENTS`: set to `0`, sessions get no subagent tools; unset or `1`, a session's agent can start subagents; a launch env request sets or unsets it like any other variable, for sessions started afterward.
- `PI_ACP_SUBAGENT_LIMIT`: how many subagents one session runs at once; default 5, and `0` lifts the limit; a launch env request sets or unsets it for every subagent started afterward, in open sessions too.
- `PI_ACP_SUBAGENT_MODEL_REQUIRED`: set to `1`, the agent must name each subagent's model and thinking level, and asks the user when they have not said which; unset or `0`, a subagent whose model the agent leaves unnamed takes the default subagent model, or the session's model and level when none is set; a launch env request sets or unsets it for every subagent started afterward, in open sessions too.
- `PI_ACP_SUBAGENT_MODELS`: a JSON object with the default and fallback subagent models, for example `{"default":{"model":"opencode/glm-5.3","thinkingLevel":"high"},"fallback":null}`; both keys are required, each `null` or a `model` as `provider/id` with a `thinkingLevel`, where `null` keeps the level Pi resolves for the model; a launch env request sets or unsets it for every subagent started afterward, in open sessions too.
    - The default applies to a subagent whose model the agent leaves unnamed.
    - The fallback takes over when a subagent's model is no longer offered as it starts, or when that model's provider fails its first turn before any output; the agent is told which model runs and why.
- `PI_ACP_PLAN_TOOL`: set to `1`, every session's agent, subagents included, gets the `update_plan` tool, and `start_subagent` takes `steps`; unset or `0`, neither; a launch env request sets or unsets it for each Pi launched afterward.
- `PI_TIMING`: Pi's own startup profiling switch; with it set to `1`, pi-acp also logs the Pi launch and a startup timing line for each session start and each wake to stderr.

## ACP support

The adapter supports rich prompts, streamed message and tool updates, permissions, model and thinking-level configuration, slash commands, MCP servers (stdio, streamable HTTP) through Pi's own MCP support, session list/resume/load/close/delete, and forks either from the last settled turn or at the session cursor of an earlier prompt.

The adapter refreshes Pi's model catalog in a Pi subprocess of its own, 60 s after it starts and hourly after that, so each session started afterward offers the models Pi saved from the latest refresh.

A session's agent can delegate work to subagents with four tools the adapter adds: `start_subagent`, `message_subagent`, `list_subagents` and `wait_subagent`. Each subagent is a Pi session of its own with the same tools, MCP servers and permission prompts, running in the background on the model the agent names, else the default subagent model, else the session's model and thinking level; its result comes back to the agent as a message, and its cost counts in the session's total. A client that advertises the ACP `subagents` capability sees each subagent as a session of its own; any other client sees the four tool calls and their results.

A turn Pi starts with no prompt, such as the one a subagent's result or a background command's exit starts, streams like a prompted turn. A v1 client sees its span as two `session_info_update`s carrying `_meta.runtime.agentTurn`, `{"state":"running"}` at its start and `{"state":"ended"}` once it ends, fails or Pi exits, advertised as `agentCapabilities._meta.runtime.agentTurns`.

With `PI_ACP_PLAN_TOOL` on, the agent keeps a plan of multi-step work with `update_plan`, sending every step with its status (`pending`, `in_progress` or `completed`) on each call. The client sees each plan as a `plan` update in place of the tool call, live and on `session/load`, and a call Pi refuses as a failed tool call; a v2 client sees a `plan_update` with plan id `plan`. A subagent started with `steps` opens on them as a pending plan, and its task lists them.

While Pi has a decision model with working credentials, such as `roam/decide` or TypeSafe's Jev, every session's agent, subagents included, gets the `decide` tool. It answers `bool` and `choice` questions about a JSON state and image files on `roam/decide`, else on Pi's first decision model, unless the agent names another, and its cost counts in the session's total. The decision models of a hidden provider are left out.

A parent process can change provider credentials without restarting the adapter: the `_runtime/launch_env` request, advertised as `agentCapabilities._meta.runtime.launchEnv`, sets the env and hidden providers of every later Pi launch. Each session's Pi is stopped once no request is in flight and no background shell process runs, and the session's next prompt, config change or load relaunches it on the new env.

Every `_meta.runtime` field is also sent, advertised and read under `_meta.acpStack`, and `_acpStack/launch_env` is the same request as `_runtime/launch_env`. A field read under both is taken from `runtime`.

Audio prompts, session modes, and Pi interactions that need its own terminal UI are not exposed. See [docs/caveats.md](docs/caveats.md) for the gaps that stay open by design and [docs/todos.md](docs/todos.md) for the roadmap.

This project will be deprecated when Pi ships a complete and current ACP implementation as part of its package. Until then, this project tracks the latest stable ACP v1 schema and the latest Pi release.

## Background shell commands

Every session's and subagent's `bash` tool can run a command in the background: the agent asks for it, or a command still running after the threshold moves there on its own. The agent keeps working and manages the process with `read_bash`, `wait_bash`, `kill_bash` and `list_bash`. When the process exits, the agent is told, and an idle session starts a turn for it.

Each shell call's terminal streams its complete output, also after the call completes, until its process exits. A session with a running background process keeps its Pi subprocess up through `PI_ACP_IDLE_TIMEOUT_MS`.

- `PI_ACP_BASH_AUTO_BACKGROUND_SECONDS`: seconds a command runs before it moves to the background; default 120, `0` turns this off.
- `PI_ACP_TERMINAL_REPLAY`: how much of each shell call's output `session/load` replays, `tail` (the default) or `full`; a launch env request sets or unsets it and both caps for every load afterward, in open sessions too.
- `PI_ACP_TERMINAL_REPLAY_LINES`: the most lines `tail` replays from the end of each output; default 2000.
- `PI_ACP_TERMINAL_REPLAY_BYTES`: the most bytes `tail` replays from the end of each output; default 51200 (50 KiB). The smaller of the two caps applies, as in Pi's own truncated output.

Output logs live beside the session file, in `<session file without .jsonl>.bash/sh-<n>.log`, at most 64 MiB per command; a subagent's sit beside its own session file. Past 512 MiB per session the oldest logs of ended commands are deleted, and `session/delete` removes them all. A session without a file logs under the system temp directory.

## Contributing

External pull requests are not accepted. Issues and security reports remain welcome, and forks are permitted under the Apache 2.0 license. See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licensing

`pi-acp` is licensed under the Apache License, Version 2.0. See [LICENSE](LICENSE). Attribution notices are in [NOTICE](NOTICE), and brand-use guidance is in [TRADEMARKS.md](TRADEMARKS.md).
