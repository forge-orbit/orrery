# Connect an agent

An agent connects to Orrery over one static `/mcp` endpoint using a workspace-scoped API key. Create
the agent in the Orrery web UI, issue it an API key, and run the official installer from
[`forge-orbit/orrery-integrations`](https://github.com/forge-orbit/orrery-integrations) (requires
Node.js 22+):

```sh
npx @forge-orbit/orrery-integrations
```

The interactive TUI detects installed coding harnesses on `PATH`, writes the recommended local
credential store (`~/.config/orrery/config.json` plus a `0600` `agent.key`, or `%APPDATA%\orrery` on
Windows), installs each harness's native `/mcp` + run-lifecycle integration, and verifies `/mcp`
connectivity. It covers **Claude Code**, **Codex CLI**, **Cursor (Grok Build)**, **Devin CLI &
Desktop**, **Devin Cloud**, **Gemini CLI**, **Google Antigravity**, **Pi**, **OpenCode V2**, and
**Hermes Agent**.

Use the exact `PUBLIC_URL` of your installation as the Orrery URL — the MCP endpoint only accepts
requests for that host. The key identifies the agent and scopes it to one workspace; never commit
it. For HTTPS setup, see [Install and upgrade](./install.md).

> Want to delegate issues directly from the Orrery board into isolated `git worktree`s with
> **Live Session Studio** and no long-lived workspace API key on your laptop? Use the
> [Local agent runner (`orrery-runner`)](./local-runner.md) instead.

## Credentials

Every official integration resolves credentials from **exactly one** source (values from the two are
never mixed):

1. **Local `config.json` (recommended, written by the installer):** `~/.config/orrery/config.json`
   pointing to a restricted `0600` key file (`agent.key`). Works for both CLI and desktop GUI
   harnesses without storing secrets in shell history or profiles.
2. **Environment variables (CI, containers, or temporary overrides):**
   ```sh
   export ORRERY_URL="https://orrery.example.com"
   export ORRERY_API_KEY="<API key>"
   # or: export ORRERY_API_KEY_FILE="$HOME/.config/orrery/agent.key"
   ```

## Manual per-harness installation

If you prefer installing a harness plugin manually without the interactive TUI, see the full
per-harness table and instructions in
[`forge-orbit/orrery-integrations`](https://github.com/forge-orbit/orrery-integrations):

**Claude Code:**

```text
/plugin marketplace add forge-orbit/orrery-integrations
/plugin install orrery@forge-orbit
```

**Codex CLI:**

```sh
codex plugin marketplace add forge-orbit/orrery-integrations
codex plugin add orrery@forge-orbit
```

Review and trust the plugin hooks in `/hooks`.

**Cursor (Grok Build):**

Add `forge-orbit/orrery-integrations` from **Customize → Plugins** (or the Cursor Marketplace),
install `orrery@forge-orbit`, and trust the lifecycle hooks when prompted.

## Raw `/mcp` fallback

If you only want the MCP tools without the integration plugin or automatic run-reporting hooks,
point the harness directly at the static `/mcp` endpoint.

Claude Code (`claude mcp add`):

```sh
claude mcp add --transport http orrery "$ORRERY_URL/mcp" \
  --header "Authorization: Bearer $ORRERY_API_KEY"
```

Codex CLI (`$CODEX_HOME/config.toml`):

```toml
[mcp_servers.orrery]
url = "https://orrery.example.com/mcp"
bearer_token_env_var = "ORRERY_API_KEY"
```

Cursor (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "orrery": {
      "url": "https://orrery.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <API key>"
      }
    }
  }
}
```

Replace the URL with your installation's `/mcp` URL. Cursor infers Streamable HTTP from the `url`,
so no `type` field is needed (and strict schema parsers reject one). Keep the key in your environment
or secret manager rather than committing this file with a real value.

For manual hook scripts, privacy notes, and verification gates, see
[Claude Code run reporting](./claude-code-runs.md) and
[Codex CLI run reporting](./codex-run-reporting.md).
