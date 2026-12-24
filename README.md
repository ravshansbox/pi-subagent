# pi-subagent

Subagent extension for pi.

## Install

```bash
pi install npm:@ravshansbox/pi-subagent
```

Add `-l` to install it in project settings.

## Usage

Pi loads the extension from `./index.ts`, adapted from pi's `examples/extensions/subagent`:

- `subagent` tool for the model, with three modes:
  - single: `{ task }`
  - parallel: `{ tasks: [...] }`, up to 8 tasks, 4 at a time
  - chain: `{ chain: [...] }`, up to 8 steps, where `{previous}` is replaced with the previous step's output

Output returned to the model is limited to 50 KB per subagent, and so is `{previous}`. The model can raise this with `maxOutputBytes`, up to 1 MB. Foreground calls keep the full output in the tool details. Background follow-ups do not carry tool details, so omitted text is discarded.

Each subagent runs in a separate `pi` process with its own context window, and receives its task through stdin so large tasks and `{previous}` output are not limited by the OS argument size. It inherits the parent session's current provider, model, thinking level and tools, passed as `--provider`, `--model`, `--thinking`, `--tools` and `--exclude-tools`. Subagents get the parent's active tools plus the tools it reaches through codemode or `tool_search`, such as MCP tools with `codemode` or `deferred` exposure. They also inherit the parent's `--exclude-tools` patterns. Subagents can use the MCP tools of servers that are still connecting. If you start Pi with `--no-mcp`, or limit MCP tools with `mcp__` entries in `--tools` or `--exclude-tools`, subagents get the same restriction. So if you limit the parent to read-only tools, subagents cannot use `bash`, `edit` or `write` either. Subagents also load the extensions you passed to the parent with `-e` or `--extension`, including extensions that register providers. Extension CLI flags passed to the parent are not forwarded. They use the parent's agent directory, including when you start Pi with a relative `--agent-dir` or `PI_CODING_AGENT_DIR` and the subagent runs elsewhere. When you start Pi with `--no-extensions`, they keep loading those explicit extensions without discovering others. They also load the skills you passed with `--skill`, including when you start Pi with `--no-skills`. When you start Pi with `--no-context-files`, `--no-skills`, `--no-prompt-templates` or `--no-themes`, subagents get the same restrictions. Relative extension and skill paths, and skill paths starting with `~` (or `~\` on Windows), are resolved from the parent's working directory, even if the subagent runs elsewhere. Override the provider, model and thinking level with optional `provider`, `model` and `thinkingLevel` fields, either at the top level for all subagents in the call or per task or chain step. `provider` and `model` must be provided together.

If you start Pi with `--api-key`, subagents using the same provider can use that key without saving it. Subagents using another provider use that provider’s own credentials. Provider names are matched case-insensitively. Use the npm installation of Pi to share inline keys with subagents.

Set a subagent's working directory with the optional `cwd` field. A relative `cwd` resolves against the session directory, and a leading `~` expands to your home folder (on Windows, so does `~\`).

Subagents whose working directory resolves to the parent's directory (including through symlinks) receive the parent's project trust decision as `--approve` or `--no-approve`. Subagents in a different directory receive neither flag and resolve project trust themselves.

Before choosing overrides, the model can use three tools to see which providers and models subagents can use:

- `list_providers`: lists providers that have at least one available model.
- `list_models`: takes a `provider` and lists its available models with their supported thinking levels, along with the current provider, model and thinking level. Provider names match case-insensitively.
- `search_models`: takes `keywords` and lists matching models grouped by provider with their supported thinking levels. Keywords match provider and model ids case-insensitively, and every keyword must match. Spaces, dots, hyphens, underscores and slashes separate words, so `claude 5.5` matches `claude-opus-5-5` and `sol 6.2` matches `sol-6-2`.

The collapsed result shows one line per subagent, with its status (`running`, `done` or `failed`) and usage, or the first line of its error. Usage shows the model as `provider/model:thinking`, without a leading `claude-` in the model name, for example `anthropic/sonnet-5-6:medium`; `:thinking` is left out for models that cannot reason. Tasks waiting for a free slot appear as `queued` in both the progress count and the task list. A task appears as `running` once its process starts. If a parallel worker fails with an error, the other running subagents are stopped, queued tasks do not start, and the error is reported once the other workers have exited. Press Ctrl+O to expand it and see the error message next to the failed task or step. If the error message is missing or blank, the expanded result shows the captured standard error (stderr). When a subagent stopped at its output limit has partial output, the expanded result shows that output without an error diagnostic.

Aborting a subagent stops its process and any processes it started. On systems without `ps` or `/proc`, abort and shutdown stop the main process but cannot find descendant processes. Add `background: true` to any mode to return at once. The result arrives later as a follow-up message, which starts a new turn once the agent is idle. Up to 5 background jobs can run at once. The status line shows how many background subagents are running. Esc does not stop background jobs, but they are stopped when the session shuts down. Session shutdown stops running subagents, including nested ones, and any processes they started, even after a subagent has finished, forcing any that ignore `SIGTERM` to stop after a grace period.

In one-shot modes (`pi -p` and `pi --mode json`), `background: true` waits for the subagent and returns its result directly instead of sending a follow-up.

Subagents can start their own subagents, up to a maximum depth. The default is 2, which allows main → subagent → subagent. Subagents at the maximum depth do not get the `subagent` tool. To change it, set `subagent.maxDepth` in `settings.json`:

```json
{
  "subagent": { "maxDepth": 3 }
}
```

Set it to `0` for no limit. Each level can start up to 8 parallel subagents, so cost can grow quickly. Any other value that is not a whole number of 0 or more shows an error, and the default is used.

The main session reads this setting and passes it down to all nested subagents.

Nested subagents cannot use `background`. A subagent's process exits when its turn ends, which would stop the job, and a late follow-up would replace its final reply.

- `background_bash` tool for the model: starts a long-running Bash command in the session working directory and returns at once with its pid and a log path. It uses Pi's configured `shellPath`, applies `shellCommandPrefix` and prepends Pi's agent bin directory to `PATH`, like the built-in bash tool. Standard output and standard error are appended to the log while the command runs and after it exits. The log is capped at 10 MiB; once it reaches the cap, later output is discarded and a truncation notice is appended to the log. When the command finishes, a notice with its exit code, or its terminating signal, is shown without starting a model turn. In one-shot modes (`pi -p` and `pi --mode json`), the tool waits for the command to exit and returns its exit code, or its terminating signal, and the log path directly, so a command that never exits keeps the run open until it is aborted. If the command cannot be launched, the tool reports the failure instead of a pid. Session shutdown waits for commands and their child processes to stop, even if Bash has already exited. It forces any that ignore `SIGTERM` to stop after a grace period and shows no completion notices during shutdown. Sending `SIGTERM` or `SIGHUP` to the reported pid forwards the signal to the command and its process group. Sending `SIGINT` stops the command and its process group. Force-stopping the reported pid with `SIGKILL` stops the command and its remaining descendants before the completion notice is shown. The tool is not offered to nested subagents, for the same reason as `background` above.

Task previews fit the terminal width. When a preview is shortened, the ellipsis uses the same dim styling as the preview text.

## Development

```bash
pnpm install
pnpm run check
```

## Releases

A push to `main` that passes the release checks creates a release, even for docs or CI changes. Features and breaking changes keep their usual version bumps; other changes get a patch release. Rapid pushes can be combined into one release.
