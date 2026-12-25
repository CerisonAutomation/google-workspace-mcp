# Unified Apps Script MCP

One production-oriented MCP server for the full Google Apps Script lifecycle plus an allowlisted Google Workspace REST gateway. It synthesizes the strongest patterns found across the public Apps Script MCP ecosystem without copying their source.

## What it combines

- Apps Script project creation, metadata, HEAD content, merge-safe updates, immutable versions, deployments, rollback, execution, process history and metrics. `apps_script_run_function` takes an API-executable `deploymentId` (not a project `scriptId`) and requires a completed, successful operation response.
- Drive-based Apps Script project discovery, which fills the Apps Script API's project-listing gap.
- Google Workspace coverage through a guarded REST gateway for Sheets, Docs, Drive, Gmail, Calendar, Tasks, Forms and Slides.
- Automatic OAuth discovery, browser launch, PKCE, one-shot loopback callback, secure token refresh and revocation.
- MCP safety annotations plus explicit `confirm=true` boundaries for deployment deletion, function execution and generic non-GET requests.
- Automatic pagination for list tools.

## OAuth behavior

1. Call `auth_status`.
2. Call `auth_setup`. It searches environment variables, `GOOGLE_OAUTH_CLIENT_JSON`, the private config directory, project-root credential files and the newest `client_secret_*.json` in Downloads.
3. If no Desktop OAuth client exists, the server opens Google Auth Platform's Clients page. Google does not expose a general public API that can create a Desktop OAuth client, so this one console action cannot be safely automated.
4. Create a **Desktop app** client and download its JSON. No path is normally needed because Downloads is auto-detected.
5. Call `auth_login`. The system browser opens immediately; the server uses PKCE and receives the callback on a random `127.0.0.1` port. The default profile is now `workspace-read`; explicitly select `apps-script` or `workspace-full` for operations that require write scopes.

A supplied access token takes precedence over all other credentials. An explicitly configured refresh token is used in memory and never overwrites stored tokens. Interactive login is refused while environment credentials are active. Stored tokens must match the configured OAuth client ID; existing token files from older versions require one interactive login to establish that binding. A new login must receive its own refresh token, never inherit an old account's refresh token. Refresh requests are coalesced within a process and serialized against setup/login/logout. The config directory is for **one server process and one account**; do not share it between concurrent independent processes. Google OAuth consent and scope enforcement remain external to this server.


Tokens and imported client configuration are stored under `~/.config/unified-appscript-mcp/` with owner-only permissions.

## Install

```bash
npm ci --ignore-scripts
npm run build
```

### Claude Code

```bash
claude mcp add --transport stdio --scope user unified-appscript -- node /absolute/path/unified-appscript-mcp/dist/index.js
```

### Cursor / Claude Desktop

```json
{
  "mcpServers": {
    "unified-appscript": {
      "command": "node",
      "args": ["/absolute/path/unified-appscript-mcp/dist/index.js"]
    }
  }
}
```

## Tool catalog

| Group | Tools |
|---|---|
| Authentication | `auth_status`, `auth_setup`, `auth_login`, `auth_logout` |
| Projects and code | `apps_script_create_project`, `apps_script_get_project`, `apps_script_get_content`, `apps_script_update_content`, `apps_script_open_editor` |
| Versions | `apps_script_create_version`, `apps_script_list_versions`, `apps_script_get_version` |
| Deployments | `apps_script_list_deployments`, `apps_script_get_deployment`, `apps_script_create_deployment`, `apps_script_update_deployment`, `apps_script_delete_deployment` |
| Runtime | `apps_script_run_function`, `apps_script_list_processes`, `apps_script_list_script_processes`, `apps_script_get_metrics` |
| Workspace | `drive_list_apps_script_projects`, `google_workspace_request` |

## Security model

- Google API calls use HTTPS and an explicit host allowlist.
- OAuth state and PKCE protect the local authorization flow.
- Token endpoint and Google API errors omit upstream response bodies; successful responses may contain sensitive Workspace records.
- Credential files use mode `0600`; their directory uses `0700`.
- Project writes preserve unmentioned files by default and refuse to lose `appsscript.json`.
- Writes are not automatically retried, avoiding automatic duplicate versions, deployments or executions. Timeouts and incomplete execution responses require reconciliation against Google execution history; avoid replaying an unconfirmed write.
- Tools annotated destructive (including Apps Script publish/update, Gmail send/trash, Drive sharing, and Sheets/Docs destructive edits) require explicit `confirm: true`, in addition to the client's approval UI. This is a server-side input guard, not proof of human authorization. Raw REST non-GET operations require the same confirmation. Existing clients must add the new parameter to their calls. Drive sharing supports user email permissions only; ownership transfer is deliberately unsupported by the dedicated tool. API redirects and nonstandard ports are refused; HTTP error messages omit response bodies. Sheets creation with sharing and Calendar creation with guests require confirmation before any API request. Successful responses and total paginated item payloads are limited to 8 MiB; a repeated pagination token is rejected. Narrow list requests rather than expecting unlimited result sets.

## Validation

```bash
npm run check
```

Run locally with Node.js 22.12+ using the committed npm lockfile. GitHub-hosted CI is not currently configured; this is a reproducible local gate, not evidence of hosted CI success. The regression tests use an in-memory MCP transport, a subprocess stdio smoke test and synthetic mocked network data; they do not call Google or use real credentials. Before release, run the same gate on supported Node versions and validate OAuth consent, scopes, account isolation and deployment rollback in a dedicated test Google Workspace.

## Research

See [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md) for the repository inventory and the capability synthesis used in this implementation.

## License

MIT. See [LICENSE](LICENSE).
