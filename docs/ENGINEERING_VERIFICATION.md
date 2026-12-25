# Engineering verification — 25 December 2026

This is a review branch, not a released or production-certified build. Changes are deliberately small and bounded to the OAuth/Workspace MCP trust boundary.

| Risk | Correction | Evidence |
| --- | --- | --- |
| New login could inherit an earlier account's refresh token | New login requires a newly issued refresh token; local tokens bound to OAuth client ID | Synthetic token parsing and isolated filesystem tests |
| Configured environment refresh could be shadowed by stale local credentials | Explicit access/refresh credentials take priority; environment refresh stays in memory | Synthetic account-switching regression |
| Concurrent refresh could overwrite token state | One in-flight refresh per process, credential changes serialized against refresh, unique atomic-write temp files | Ten concurrent calls resolve to one mocked refresh; no network to Google |
| Implicit broad OAuth permissions | Read-only Workspace profile by default; incremental grant union disabled | Schema and source review; real consent not yet verified |
| Sharing a sheet or creating Calendar guest events bypassed explicit confirmation | Confirm before creating anything when sharing/adding guests | In-memory MCP denial and success tests |
| Unbounded responses/repeated next-page tokens | 8 MiB streamed response and paginated payload limit; duplicate page guard | Synthetic stream cancellation and pagination tests |
| Drive query literals could be improperly escaped | Central backslash/apostrophe escaping for structured filters | Literal regression |
| Outdated dependencies reported 9 vulnerable package entries (1 critical, 3 high, 5 moderate) | MCP SDK 1.32.3, Zod 4.6.7 and patched transitive dependencies; minimum Node 22.12 | npm production audit reported zero vulnerable entries after updates |
| Build did not demonstrate actual entry point | Stdio MCP subprocess initializes, lists tools and rejects unconfirmed send | Offline stdio smoke test |

## Reproduce

Verified separately on Node 22.12.0 (minimum supported) and Node 24.24.0, npm 11.21.3:

```sh
npm ci --ignore-scripts
npm run check
```

At commit `613560fd`, both Node versions passed a clean lockfile install, type checking, build, and all 10 offline tests. The follow-up API contract fix was verified in a fresh checkout on Node 24.24.0: clean lockfile install, type checking, build and **13/13 offline tests** passed, including three new in-memory MCP scenarios. The operation-scoped follow-up was then verified against the same locked dependencies on **Node 24.24.0 and Node 22.12.0: type checking, build, and all 21/21 offline tests passed on each runtime**, including the stdio entry point. The local stdio-lease follow-up was verified from a fresh checkout with `npm ci --ignore-scripts` and `npm run check` on **both Node 24.24.0 and Node 22.12.0: 25/25 offline tests passed in each runtime**, including authenticated synthetic subprocess tests. The locked install was reused across the two runtimes. No Google API request, real credential, email delivery, calendar update, sharing, or deployment took place.

## Follow-up API contract corrections

- Apps Script's current [scripts.run contract](https://developers.google.com/apps-script/api/reference/rest/v1/scripts/run) takes an API-executable deployment ID. The tool now requires `deploymentId` and distinguishes unsuccessful, incomplete, malformed and ambiguous transport outcomes from a completed execution. It does not expose upstream execution exception text or retry uncertain writes.
- Drive's [permissions.create contract](https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions/create) requires explicit ownership-transfer acknowledgement and notifications. The dedicated sharing tool now rejects the unsupported `owner` role; it only creates email-addressed user permissions with explicit confirmation. Shared-drive listing flags are not passed to non-list methods.
- These checks exercise the actual MCP tools with mocked responses, not remote Google behavior.

## Operation-scoped hardening

- A common tool wrapper holds an in-process authorization-change gate for the entire invocation. Its access token is memoized within that invocation, including all pages and secondary writes. Tests suspend spreadsheet sharing between two requests, change a synthetic token, and show both requests still use account A; concurrent setup/logout refuse to proceed. A pending mock revocation also blocks an ordinary operation. Whole-operation pinning is single-process behavior; the stdio process lease below excludes a second compliant local process. It is not a distributed lock, OAuth consent proof or live account-switch test.
- Stored Unix credential directories and files reject group/other access, unexpected owner and symlinks. The opened credential file is rechecked and opened without following symlinks where the platform supports it. Offline filesystem tests use a temporary home and refuse to revoke or delete through unsafe paths. Windows ACLs and adversarial same-user filesystem replacement are outside this proof.
- Spreadsheet and document creation report their known IDs when a subsequent write fails; missing IDs or transport ambiguity trigger a reconcile-before-retry error. Apps Script publish reports any confirmed version before an uncertain deployment. No compensating deletes, replay or rollback is attempted.
- Gmail search uses five concurrent metadata requests at most within one invocation, waits for all already-launched siblings on failure, preserves order, caps aggregate data and returns a page token. Sheets and Calendar list tools expose continuation tokens; Calendar event paging holds the original `requestTimeMin` stable. A shared wrapper caps serialized MCP output to 8 MiB. Tests demonstrate fan-out, aggregate overflow and a failure race without external calls.

## Local stdio process ownership

- The stdio server atomically acquires a mode-0600 `server.lock` in the checked owner-private local config directory before connecting its MCP transport. The lock contains only PID and start time. A second compliant process fails closed rather than stealing the lease or loading credential files. Normal idle shutdown removes only the owned inode; interrupted tool/auth operations retain the marker for explicit reconciliation. No timeout or PID-age based takeover is attempted.
- Synthetic subprocess tests exercise the actual stdio entry point with a preload that replaces every Google fetch: authenticated status, confirmation rejection, a mocked confirmed send with bearer header, second-process exclusion, idle release/reacquisition, SIGTERM during an in-flight call retaining the lock and refusing takeover, and rejection of a symlink lease while preserving its target. No real Google request is made.
- Additional checks cover explicit environment credential status despite unrelated unsafe local token paths, confirmed/mismatched Apps Script deployment receipts and an oversized serialized Docs tool response.
- The lease is scoped to cooperating stdio entrypoints on a local filesystem. It does not prevent other programs running as the same OS account from deleting the lock, does not cover direct library embedding, is not distributed coordination, and deliberately leaves stale locks after interrupted or unclean shutdowns. See README recovery guidance.

## Release gates still open

- Validate OAuth consent, scopes, full account switching and revocation end-to-end in a disposable Workspace account. Whole-tool token pinning and single-process gating are covered by mocks; the local lifetime lease rejects a second compliant stdio process rather than supporting concurrent credential use; no distributed credential lock is claimed.
- Validate API contract shapes and all dedicated tools against Google test resources. Partial-success identifiers and reconcile-before-retry errors exist; actual recovery and rollback still need rehearsal. No automatic replay of ambiguous writes.
- Recheck the supported Node matrix and dependency advisories before release; restore hosted CI when the owner approves enabling it. The review branch has no GitHub Actions workflow configured, so hosted CI was not verified.
- A boolean confirmation field is not proof of human authorization. Use a trusted MCP client with explicit approval for outbound or privileged actions. Raw REST uses the Google-granted scopes and is not operation-level authorization.
- Resource output and user data remain sensitive even on read-only requests. Treat tool-returned text as untrusted data.
