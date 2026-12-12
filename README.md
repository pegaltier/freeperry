# freeperry (freep)

A TypeScript port of [microsoft/FreeHand](https://github.com/microsoft/FreeHand), derived from [Freehand-tui](https://github.com/pegaltier/Freehand-tui): an agent harness made of a short prompt, one `bash` tool, a model-editable transcript and a meter. Instead of scriptc and the `tui` package, it is compiled to a native executable by [PerryTS](https://github.com/PerryTS/perry), and the interactive UI is drawn with Perry's built-in `perry/tui`.

The binary is `freeperry`; `freep` is the short alias.

## Building the native binary

```sh
npm install
npm run build:native      # perry compile src/main.ts -o dist/freeperry
ln -s freeperry dist/freep
./dist/freeperry login openai     # or anthropic, openrouter, copilot, openai-chat
./dist/freeperry                  # interactive
./dist/freeperry -p "task"        # headless (--json, or "-" to read stdin)
```

Release builds (Linux x64/arm64, macOS arm64/x64, Windows x64) are produced by `.github/workflows/release.yml`; Linux is built with the `Dockerfile`.

## Running with Node.js

Node 24+ runs everything except the interactive UI (which needs `perry/tui`): headless runs, `login`, `status`, sessions, MCP and the test suite.

```sh
npm install && npm run build
freeperry -p "list the TypeScript files" --json
```

## Keys

Keys in the message box, while freeperry is running:

| Key | Action |
| --- | --- |
| Enter | Send (while the model works, the message is delivered at its next step) |
| Alt+Enter, Ctrl-J | New line |
| ↑ ↓ | Go through what you sent |
| ↑ on empty input, while busy | Take back the last queued message |
| Ctrl-R | Search what you sent |
| Ctrl-F | Find words in the conversation (Enter: older) |
| Alt-↑ Alt-↓ | Previous / next message of yours |
| Tab, Ctrl-Y | Complete a `/command` or `@file` being typed |
| PgUp PgDn End | Scroll / back to newest |
| Alt-P | Switch model |
| Ctrl-L | Redraw |
| Ctrl-G | Write the message in `$VISUAL` or `$EDITOR` |
| Ctrl-Z | Suspend (`fg` brings it back) |
| Esc, Ctrl-C | Stop the turn |
| Esc Esc | Clear the input, or rewind |
| Ctrl-V | Paste an image |
| Ctrl-O | Show commands' output in full |
| Ctrl-D | Quit |
| `!cmd` / `!!cmd` | Run a command and share it / without sharing |

`perry/tui` delivers raw terminal input, so freeperry parses keys itself (`src/keys.ts`) and keeps its own message-box editor (`src/editor.ts`).

## Providers and credentials

| Provider | Login command | Environment variable |
| --- | --- | --- |
| `openai` | `login openai` | `OPENAI_API_KEY` |
| `anthropic` | `login anthropic` | `ANTHROPIC_API_KEY` |
| `openai-chat` | `login openai-chat` | `OPENAI_API_KEY` by default, or the name given with `--api-key-env VAR`; use `--api-base URL` for a compatible endpoint |
| `openrouter` | `login openrouter` | `OPENROUTER_API_KEY` |
| `copilot` | `login copilot` | `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN` |

`login` saves the key for later use. An environment variable takes precedence over a saved key.

## Ported

- Providers: OpenAI Responses, Anthropic Messages, OpenAI-compatible Chat Completions, OpenRouter and GitHub Copilot (streaming, retry, images)
- One bash tool with timeout, detach to a log, output clipping
- Transcript the model can edit (`transcript.json` is reloaded before every request); meter line after each turn
- Sessions: continue, resume, fork, rewind, delete to trash; snapshots with diff and undo (shadow git repo)
- AGENTS.md/CLAUDE.md, skills, user commands, MCP client (`mcp add|remove|list|tools|call`)
- HTML export, `status`, `check`, `models`, `stats`, `doctor`, `gc`, `update`
- Interactive TUI: immediate prompt and progress feedback, slash commands, pickers, history, find, `/copy`, `/export`, login

## GitHub Copilot

1. Enable GitHub Copilot on your account. Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new) with the account permission **Copilot Requests** enabled. Use a short expiration and only the permissions you need.
2. Run `freeperry login copilot` and paste the token at the hidden prompt. Alternatively, set `COPILOT_GITHUB_TOKEN` in your environment without putting the token in shell history.
3. Run `freeperry --provider copilot -p "Say hello"`. Usage counts against your Copilot allowance.

For fine-grained tokens, the provider looks up the account's Copilot API endpoint and sends the token to that endpoint. OAuth tokens are exchanged for short-lived Copilot tokens. Both flows use GitHub's internal endpoints, which are not documented public APIs and may change.

## Security

- A custom `--api-base` receives the provider credential: the fine-grained token itself, or the short-lived token for OAuth flows. Only point `--api-base` at endpoints you trust.
- Prefer environment variables over typing tokens on the command line, so they stay out of shell history.

## Not ported

- Web UI, desktop app, ACP
- Bedrock, Azure and Vertex providers
- ChatGPT sign-in
- Vim mode
- Model metadata catalogs. Default models and prices are approximations; see the defaults in `src/config.ts`.
- The supported Copilot SDK, which runs its own agent runtime instead of this harness

## Development

```sh
npm run typecheck   # type check
npm test            # tests (Node)
npm run build       # Node.js build into dist/ (no interactive UI)
npm run build:native
```

- `src/ui.ts` holds the UI state and renders to plain styled lines (`Ui.render`); `src/perry-app.ts` paints them with `perry/tui` and forwards input. Only `src/main.ts` (the native entry) imports it, so the rest runs and is tested under Node.
- `docker build --target build -t freeperry-build .` builds the Linux binary.

## License

MIT. See [LICENSE](LICENSE).
