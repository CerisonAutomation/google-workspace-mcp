# Unified Apps Script MCP

A local MCP server for Google Apps Script and selected Workspace operations, plus an allowlisted Google REST gateway. It is not a production-certified release. Its architecture separates OAuth credentials, typed Apps Script operations, and a bounded REST gateway.

## What it combines

- Apps Script project creation, metadata, HEAD content, merge-safe updates, immutable versions, deployments, rollback, execution, process history and metrics. `apps_script_run_function` takes an API-executable `deploymentId` (not a project `scriptId`) and requires a completed, successful operation response.
- Drive-based Apps Script project discovery, which fills the Apps Script API's project-listing gap.
- Google Workspace coverage through a guarded REST gateway for Sheets, Docs, Drive, Gmail, Calendar, Tasks, Forms and Slides.
- Automatic OAuth discovery, browser launch, PKCE, one-shot loopback callback, secure token refresh and revocation.
- MCP safety annotations plus explicit `confirm=true` boundaries for deployment deletion, function execution and generic non-GET requests.
- Bounded automatic pagination for Apps Script and Drive list tools; explicit continuation tokens for Gmail, Sheets and Calendar listings. Calendar event continuations reuse the original `requestTimeMin` and other filters.

## OAuth behavior

1. Call `auth_status`.
2. Call `auth_setup`. It searches environment variables, `GOOGLE_OAUTH_CLIENT_JSON`, the private config directory, project-root credential files and the newest `client_secret_*.json` in Downloads.
3. If no Desktop OAuth client exists, the server opens Google Auth Platform's Clients page. Google does not expose a general public API that can create a Desktop OAuth client, so this one console action cannot be safely automated.
4. Create a **Desktop app** client and download its JSON. No path is normally needed because Downloads is auto-detected.
5. Call `auth_login`. The system browser opens immediately; the server uses PKCE and receives the callback on a random `127.0.0.1` port. The default profile is now `workspace-read`; explicitly select `apps-script` or `workspace-full` for operations that require write scopes.

**Credential precedence and account consistency.** A supplied access token takes precedence over all other credentials. An explicitly configured refresh token is used in memory and never overwrites stored tokens. Interactive login is refused while environment credentials are active. Stored tokens must match the configured OAuth client ID; existing token files from older versions require one interactive login to establish that binding. A new login must receive its own refresh token, never inherit an old account's refresh token. Refresh requests are coalesced within a process. Each complete Google tool invocation pins one access token, and setup/login/logout are rejected while any tool operation is in flight. `auth_connect` holds the authorization-change gate across setup and login.

**Local process lease.** The stdio entry point enforces one server process per local credential directory with an exclusive `server.lock` before accepting tools. A second process exits without reading or mutating credentials. Idle shutdown releases its own lock; an interrupted tool or authorization change deliberately leaves a stale marker. This is a local filesystem lease for cooperating stdio processes, not a distributed lock or protection against another program running as the same OS user.

An access token may expire during a long operation; the tool fails rather than silently switching accounts. Google OAuth consent and scope enforcement remain external to this server.


Tokens and imported client configuration are stored under `~/.config/unified-appscript-mcp/`. Existing credential paths must be regular files/directories, not symlinks. On Unix-like systems the app rejects group/other access and non-owner paths; new files use `0600` and the directory uses `0700`. If an older local config is rejected, inspect its ownership and permissions before correcting them. Windows ACL security is not verified by these mode checks.


### Recover an interrupted server

Stop all older MCP server versions before upgrading; an old version does not participate in this lease. If a client reports that the credential directory is already leased, stop the other MCP client/server first. With all relevant servers stopped, inspect the owner PID and start time in `~/.config/unified-appscript-mcp/server.lock`. Verify that the process is no longer running, and reconcile any unconfirmed Google operations or token changes before proceeding. PID age or reuse is not proof that a process is gone.

Only after those checks, remove that exact stale `server.lock` file and restart one server. Do not remove `credentials.json` or `client.json`, and do not remove a live lease to start another process. A symlink or unexpectedly permissive credential path is a separate configuration error; inspect it rather than replacing it blindly. Direct library embedding or shared/network-mounted credential directories are not supported by this local lease.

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
| Authentication | `auth_status`, `auth_setup`, `auth_login`, `auth_connect`, `auth_logout` |
| Projects and code | `apps_script_create_project`, `apps_script_get_project`, `apps_script_get_content`, `apps_script_update_content`, `apps_script_patch_file`, `apps_script_open_editor` |
| Versions | `apps_script_create_version`, `apps_script_list_versions`, `apps_script_get_version` |
| Deployments | `apps_script_list_deployments`, `apps_script_get_deployment`, `apps_script_create_deployment`, `apps_script_update_deployment`, `apps_script_delete_deployment`, `apps_script_publish` |
| Runtime | `apps_script_run_function`, `apps_script_list_processes`, `apps_script_list_script_processes`, `apps_script_get_metrics` |
| Workspace tools | `drive_list_apps_script_projects`, `drive_*`, `docs_*`, `sheets_*`, `gmail_*`, `calendar_*` |
| Raw REST | `google_workspace_request` (allowlisted hosts; non-GET requires confirmation) |

## Security model

- Google API calls use HTTPS and an explicit host allowlist.
- OAuth state and PKCE protect the local authorization flow.
- Token endpoint and Google API errors omit upstream response bodies; successful responses may contain sensitive Workspace records.
- Credential files and directories reject unsafe Unix ownership/permissions and symlink paths; see OAuth behavior above.
- Project writes preserve unmentioned files by default and refuse to lose `appsscript.json`.
- Writes are not automatically retried, avoiding automatic duplicate versions, deployments or executions. Timeouts and incomplete execution responses require reconciliation against Google execution history; avoid replaying an unconfirmed write.
- Tools annotated destructive (including Apps Script publish/update, Gmail send/trash, Drive sharing, and Sheets/Docs destructive edits) require explicit `confirm: true`, in addition to the client's approval UI. This is a server-side input guard, not proof of human authorization. Raw REST non-GET operations require the same confirmation. Existing clients must add the new parameter to their calls. Drive sharing supports user email permissions only; ownership transfer is deliberately unsupported by the dedicated tool. API redirects and nonstandard ports are refused; HTTP error messages omit response bodies. Sheets creation with sharing and Calendar creation with guests require confirmation before any API request. Successful HTTP responses, aggregate paginated item payloads and serialized MCP tool results are limited to 8 MiB; a repeated pagination token is rejected. Gmail search reads metadata in batches of no more than five outstanding requests per invocation and returns a continuation token. Narrow list requests rather than expecting unlimited result sets. A document/sheet created before text insertion or sharing fails is reported with its ID for reconciliation; Apps Script publish reports any confirmed version before an uncertain deployment. No compensating deletes or automatic replay are attempted.

## Validation

```bash
npm run check
```

The 25 December 2026 review recorded local gates with **25/25 offline tests passing on each of Node 22.12.0 and 24.24.0**, including synthetic stdio process-lock checks. See [engineering verification](docs/ENGINEERING_VERIFICATION.md). Run locally with Node.js 22.12+ using the committed npm lockfile. GitHub-hosted CI is not currently configured; this is a reproducible local gate, not evidence of hosted CI success. The regression tests use an in-memory MCP transport, authenticated synthetic stdio subprocess tests and mocked network data; they do not call Google or use real credentials. Before release, run the same gate on supported Node versions and validate OAuth consent, scopes, account isolation and deployment rollback in a dedicated test Google Workspace.

## Research

See [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md) for the repository inventory and the capability synthesis used in this implementation.

## License

MIT. See [LICENSE](LICENSE).
