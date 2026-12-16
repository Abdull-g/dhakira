# Changelog

## 0.4.0 · 2026-12-16

- Inspect a saved decision, its project and the original exchange in Source memory. Review a correction or retire the source from automatic recall without rewriting history.
- Choose same-project sharing separately from local capture. Pause automatic memory or exclude future captures. Unscoped history stays available for local inspection.
- Use local keyword search. The service waits for its initial index pass before accepting requests. Overlapping proxy captures are sequenced and recheck privacy before writing.
- Give a save priority when a lookup overlaps it. A busy lookup can return no context rather than interfere with the record. Checking status and refreshing sources no longer start an idle rescan.
- Choose whether to extract facts during setup. Capture and keyword recall work without a model download. A missing external key no longer selects a local model.
- Find a database decision by its exact project code even when the conversation names the database engine rather than using the word “database”.
- Run `dhakira --version` to identify the installed command. First launch stays in the foreground and leaves login settings alone. Existing login items aren’t changed.
- Reconnecting refreshes recognized hook paths. Disconnecting preserves unrelated handlers. A newly created Codex configuration can be connected again after removal.
- Replaced recorded traffic in the test suite with synthetic requests and responses.

**Verification:** The packaged hooks were tested with synthetic events, not signed-in Claude Code or Codex sessions. If the service shuts down during a save, the unfinished exchange can remain on disk without becoming available for recall.

**Compatibility:** new wallets only. An in-place upgrade from 0.3.x, secure deletion and restore aren’t verified. Model-assisted search isn’t active in the running service. See the [setup guide](guides/handoff.md).

## 0.3.1 · Source only · 2026-09-06

- Fixed extraction for single-exchange hook captures, filtered failed responses and collapsed long code blocks in searchable turns.
- Added keyword fallback for empty hybrid results, normalized fallback scores and skipped oversized entries when composing context.
- Enforced project-only retrieval when selected, aligned explicit project IDs and extended incognito mode to recall.
- Expanded secret filtering before external extraction and restricted cross-origin writes to the local service.
- Added `doctor`, recall diagnostics, model residency controls and automatic expiry checks. Expiry does not erase raw captures.

## 0.3.0 · 2026-08-17

- Added Claude Code and Codex hooks, `connect` and `disconnect`. The proxy became optional for these clients.
- Added local ingest and recall endpoints, project identification, tiered memories, consolidation and soft retirement.
- Bounded context assembly across profile, project notes and retrieved turns. Added a 1.5-second hook timeout.
- Restricted capture paths to the wallet and protected malformed tool configurations from accidental replacement.

## 0.2.8 · 2026-05-15

Separated extraction from search. Fixed local fact extraction and duplicate handling, made external extraction opt-in during setup and filtered autocomplete requests.

## 0.2.7 · 2026-05-13

Fixed provider matching for wildcard proxy routes and pass-through authentication.

## 0.2.6 · 2026-05-12

Fixed the CLI entry point when launched through a global npm symlink.

## 0.2.5 · 2026-05-10

Added `record`, `search`, `profile` and their dashboard counterparts. Introduced automatic profile synthesis and replaced direct profile editing with a generated view.

## 0.2.4 · 2026-05-07

Added streaming and non-streaming OpenAI Chat Completions capture. Made the second capture pipeline the default when no version is set. Fixed premature startup messages.

## 0.2.2 · 2026-05-06

Corrected connection instructions and configuration examples. No runtime changes.

## 0.2.1 · 2026-05-06

Added proxy pass-through configuration, model warmup and health checks. Improved shutdown and first-run instructions.

## 0.2.0 · 2026-05-03

Introduced staged classification, sanitization, tool-aware turn extraction and quality checks. Indexed turns and facts instead of raw conversation archives.

## 0.1.x

- **0.1.6 · 2026-04-29** — Fixed streamed response capture.
- **0.1.5 · 2026-04-07** — Reported an existing service instead of failing with a port error.
- **0.1.4 · 2026-04-04** — Improved CLI guidance for `npx` and global installs.
- **0.1.0 · 2026-03-30** — First local memory wallet.
