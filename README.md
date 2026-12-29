# dsh-openai-oauth

Fork of [DGPisces/dsh-openai-oauth](https://github.com/DGPisces/dsh-openai-oauth) adapted to
DeepSeek Harness 0.2.x (tested on DSH `0.2.2-rc.5`).

Use GPT models from your ChatGPT account as the main model in DeepSeek Harness. Harness keeps
its own agent loop and runs its own tools. This package connects its LLM interface to the
official local Codex app-server, which handles ChatGPT login, credential storage, token
refresh, and model access.

You do not need an OpenAI API key. The package does not copy another Codex installation's
`auth.json`, implement its own OAuth client, or call an unpublished ChatGPT endpoint.

## What this fork changes (vs upstream 0.4.0)

- **DSH 0.2.x LLM adapter API.** The upstream plugin was built for DSH `0.1.0-rc.6`. This fork
  migrates `CodexAppServerAdapter` to the 0.2.x contract: `CallId` → `ToolCallId`,
  `providerInfo(provider)` / `listModels(provider)` / `resolveModel(provider, model, signal)`,
  tool results read from `role: "tool"` messages instead of `tool-result` blocks, the
  `{ response, blocks? }` replay envelope, and deduplicated model listing.
- **Client module.** Removed the no-longer-existing `@deepseek-ai/dsh-client-runtime` inject
  entry; the client types now come from `@deepseek-ai/cordis` plus
  `@deepseek-ai/dsh-client-ui-renderer`.
- **Codex CLI 0.180.0.** The model catalog served by Codex depends on the Codex binary. With
  the old `0.146.0` the same Plus account only saw `gpt-5.6-luna`; with `0.180.0` it sees the
  GPT-6.x lineup (including `gpt-6.3-astra`). 0.180.0 also dropped the `tools.view_image`
  config flag, which is no longer passed.
- **Container-friendly proxy + CA support.** `<CODEX_HOME>/proxy.env` (KEY=VALUE lines) or
  `DSH_CODEX_PROXY` is merged into the environment of both the Codex app-server and the login
  child process, and `SSL_CERT_FILE` is honored. This matters in containers behind a proxy or
  with an empty `/etc/ssl/certs`.
- **Full Codex access by default.** Codex threads are created with `approvalPolicy: "never"`
  and `sandbox: "danger-full-access"` (upstream used `read-only`), so the model's environment
  prompt does not declare the workspace read-only and file edits can run.
- **Tool-registry changes mid-session.** DSH may add or remove tools during a session (e.g.
  `session_handoff` disappears when session pressure drops). Codex accepts dynamic tools only
  at `thread/start`, so instead of failing the turn with `UNSUPPORTED_OPTION`, the adapter
  starts a fresh Codex thread with the current tool set and replays the Harness conversation
  into it. The leading Harness system message is also passed as Codex base instructions, since
  `options.system` is empty for loop-built requests.
- **Declared compatibility.** `engines.dsh` and `dsh.compatibility.dshReleases` mark DSH
  0.2.x releases as supported.
- **Reserved `mcp__*` tool names (local patch, 0.4.2).** Codex app-server 0.180.0 rejects
  dynamic tools named `mcp` or starting with `mcp__` (`dynamic tool name is reserved`),
  which broke every session with DSH MCP tools (e.g. `mcp__nx__nx_add_base_view`). The
  adapter now sends such names as `mcp_<server>__<tool>` on the Codex wire and maps the
  `item/tool/call` name back to the DSH tool name. Names with characters outside
  `[a-zA-Z0-9_-]`, over 128 characters, or colliding wire names are sanitized/disambiguated
  as well.
- **No visible console for the Windows app-server (local patch, 0.4.3).** On Windows the
  native `codex.exe` is a console program; spawning it through the Node wrapper from the
  GUI Harness allocated a visible Windows Terminal window, and closing that window killed
  the app-server with `STATUS_CONTROL_C_EXIT` (`3221225786` / `0xC000013A`). The app-server
  now spawns the native `codex.exe` directly with `windowsHide: true`, so no console window
  appears and it cannot be killed by closing one.
- **Image input (local patch, 0.4.4).** The adapter no longer throws
  `Codex app-server image bridging is not implemented` when a conversation contains images.
  Image blocks in the new user input are read through the Harness `attachments` service and
  sent as Codex `turn/start.input` `image` items with base64 data URLs; images in earlier
  history are not re-sent (the Codex thread owns its history).
- **Image generation on the ChatGPT plan (local patch, 0.4.5).** Each Codex thread is started
  with a complete `config.features` table that keeps every other built-in tool disabled but
  enables `image_generation`; the base instructions tell the model it may use the built-in
  `image_gen` tool when asked to create or edit an image. Completed `imageGeneration` items
  (base64 PNG in `result`, saved file as fallback) are stored through the Harness attachment
  service and yielded as assistant `image` blocks, so the picture is shown in the chat and
  saved under `<CODEX_HOME>/generated_images/<thread>/`. No `OPENAI_API_KEY` is needed — it
  uses the signed-in ChatGPT plan, and the model must be a plan that offers image generation.
- **Bundled Codex skills hidden from the model (local patch, 0.4.6).** Codex advertises its
  bundled system skills (including `imagegen`) in the model context; inside Harness the model
  then called the Harness `skill` tool with `imagegen` and failed with "skill imagegen is
  unknown or no longer available". The app-server is now started with
  `-c skills.bundled.enabled=false`, so those skills are not advertised and the model calls
  the built-in `image_gen` tool directly.
- **Stopping a turn no longer breaks the next message (local patch, 0.4.7).** After an abort
  the adapter used to leave the interrupted Codex turn's remaining deltas and
  `turn/completed` in the thread queue (or a pending dynamic tool call in the session), so the
  next message immediately finished as "aborted" or failed until resent. On abort the adapter
  now answers pending tool calls as cancelled, interrupts the turn, and drains its events
  (5 s timeout, then the thread is replaced with a replayed conversation); a stale pending
  tool call followed by a new user message is cancelled the same way and the new message
  starts a fresh turn.

## Requirements

- Node.js 22.19 or newer
- DeepSeek Harness `0.2.0-rc.2` or newer (validated on `0.2.2-rc.5`)
- A ChatGPT account with Codex access (Plus works)

## Install

Install this fork as a DSH profile plugin, for example by pointing the plugin manager at this
repository, or directly:

```sh
npx @deepseek-ai/dsh plugin --profile web add github:Babloved/dsh-openai-oauth
```

The package root is the plugin; `lib/` contains the built artifacts committed for consumers.

## Sign in with ChatGPT

Start the Harness web interface and open **Settings → OpenAI OAuth**, then **Sign in with
ChatGPT**. Finish authorization in the OpenAI page. The GPT models available to your account
appear in the normal Harness model picker.

That browser flow uses a loopback callback on `http://localhost:1455/auth/callback`. When the
Harness runs inside a container (or anywhere the browser cannot reach that callback), use the
**device-code flow** instead:

```sh
# pnpm-based (normal DSH installation)
npx @deepseek-ai/dsh plugin --profile web exec dsh-codex-login --device-auth

# or run the login entry directly from the installed profile
node <profile>/node_modules/dsh-openai-oauth/lib/login.js --device-auth
```

Open <https://auth.openai.com/codex/device> in any browser, sign in, and enter the one-time
code printed by the command (valid for 15 minutes). In ChatGPT account settings, confirm
device-code sign-in is allowed for Codex if prompted.

The login is stored under `~/.deepseek-harness/codex` (or `DSH_CODEX_HOME`). Codex owns the
credentials and refreshes them when needed.

### Proxies and TLS

If the machine running DSH must egress through a proxy, create
`<CODEX_HOME>/proxy.env`:

```sh
# ~/.deepseek-harness/codex/proxy.env
HTTPS_PROXY=http://user:pass@host:port
HTTP_PROXY=http://user:pass@host:port
ALL_PROXY=http://user:pass@host:port
# SSL_CERT_FILE=/path/to/ca-bundle.pem
```

`DSH_CODEX_PROXY=http://host:port` works as a single-variable alternative. These variables are
passed to the Codex app-server and to `dsh-codex-login`.

If the container has no system CA store (`/etc/ssl/certs` missing), export Node's bundled
roots once and point `SSL_CERT_FILE` at the file:

```sh
node -e "require('fs').writeFileSync(process.env.HOME + '/.deepseek-harness/codex/ca-bundle.pem', require('tls').getCACertificates('default').join('\n'))"
echo "SSL_CERT_FILE=$HOME/.deepseek-harness/codex/ca-bundle.pem" >> ~/.deepseek-harness/codex/proxy.env
```

Restart the DSH profile or toggle the plugin after changing `proxy.env` so the Codex child
process is respawned with the new environment.

## Select a model

Choose the provider and model in the Harness interface, or set them in `~/.dsh/settings.yaml`:

```yaml
agent-default-model:
  provider: openai-codex
  model: gpt-6.3-astra
  reasoningEffort: high
```

The plugin reads the model list from the signed-in Codex account and the installed Codex
version. It does not keep a hardcoded list of GPT versions. If only `gpt-5.6-luna` is offered,
the bundled `@openai/codex` is older than the account's catalog — update it.

## Uninstall

Remove the package from every current Harness profile while keeping the ChatGPT login for a
future reinstall:

```sh
npx -y dsh-openai-oauth uninstall
```

For a clean uninstall that also signs out and deletes `~/.deepseek-harness/codex`:

```sh
npx -y dsh-openai-oauth uninstall --purge-auth
```

## Local development

```sh
npm install
npm test
```

The dev dependencies track DSH `0.2.2-rc.5`. Building in a container that already has DSH can
also resolve the packages from the DSH installation's `node_modules`.

This is an independent community plugin. It is not endorsed by DeepSeek or OpenAI.

## License

MIT — see [LICENSE](LICENSE). Original work Copyright (c) 2026 DGPisces; fork modifications
Copyright (c) 2026 Babloved.
