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

At commit `613560fd`, both Node versions passed a clean lockfile install, type checking, build, and all 10 offline tests. The follow-up API contract fix was verified in a fresh checkout on Node 24.24.0: clean lockfile install, type checking, build and **13/13 offline tests** passed, including three new in-memory MCP scenarios. No Google API request, real credential, email delivery, calendar update, sharing, or deployment took place. The follow-up changes have not yet been rerun on Node 22.

## Follow-up API contract corrections

- Apps Script's current [scripts.run contract](https://developers.google.com/apps-script/api/reference/rest/v1/scripts/run) takes an API-executable deployment ID. The tool now requires `deploymentId` and distinguishes unsuccessful, incomplete, malformed and ambiguous transport outcomes from a completed execution. It does not expose upstream execution exception text or retry uncertain writes.
- Drive's [permissions.create contract](https://developers.google.com/workspace/drive/api/reference/rest/v3/permissions/create) requires explicit ownership-transfer acknowledgement and notifications. The dedicated sharing tool now rejects the unsupported `owner` role; it only creates email-addressed user permissions with explicit confirmation. Shared-drive listing flags are not passed to non-list methods.
- These checks exercise the actual MCP tools with mocked responses, not remote Google behavior.

## Release gates still open

- Validate OAuth consent, scopes, account switching and revocation end-to-end in a disposable Workspace account. Two-process use is not supported; single-process serialization is not a distributed credential lock.
- Validate API contract shapes and all dedicated tools against Google test resources; add a rollback/reconciliation procedure for partial success of multi-step publish, document creation and sharing. No automatic replay of ambiguous writes.
- Recheck the supported Node matrix and dependency advisories before release; restore hosted CI when the owner approves enabling it. The review branch has no GitHub Actions workflow configured, so hosted CI was not verified.
- A boolean confirmation field is not proof of human authorization. Use a trusted MCP client with explicit approval for outbound or privileged actions. Raw REST uses the Google-granted scopes and is not operation-level authorization.
- Resource output and user data remain sensitive even on read-only requests. Treat tool-returned text as untrusted data.
