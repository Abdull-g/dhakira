# Contributing to Dhakira

Start with a concrete example. “Codex repeated a retired decision in a new chat” gives us a place to look. “Memory is broken” doesn’t tell us whether the exchange was saved, found or used.

[Report a bug](https://github.com/Abdull-g/dhakira/issues/new?template=bug.yml) or [suggest an improvement](https://github.com/Abdull-g/dhakira/issues/new?template=feature.yml). Use invented data. For unexpected disclosure, follow [Security](SECURITY.md) instead.

## Make a change

Every change goes through a pull request against `main`, including documentation and maintainer edits. Start a short-lived branch from current `main`. Use a separate account or VM with no personal wallet, assistant setup or provider credentials. We use Node.js 22.22.3 and npm. The lockfile includes native dependencies.

```sh
node --test .github/checks/repository.test.mjs
npm ci
npm run check
npm run build
npm run test:run -- --maxWorkers=1 --no-file-parallelism test/architecture test/hooks test/cli/onboarding-guidance.test.ts test/cli/symlinked-entry.test.ts test/integration/baseline-replay.test.ts test/integration/corpus-replay.test.ts
```

The metadata job checks tracked paths, links and package metadata without installing dependencies. For branches in this repository a separate Linux job builds the package, installs it in a disposable prefix and checks synthetic saves across shutdown and restart. It uses no client accounts and never publishes. These are focused checks, not a full release test. Run the tests for the area you changed as well. Some tests start local services or use native models. Check prerequisites before running them. Never use a real wallet or a recorded chat as a fixture.

## What to protect

- Keep tool-specific formats in `src/hooks/`. An unavailable service must leave the chat usable. Keep the 1.5-second hook deadline.
- Keep storage, capture, retrieval and context assembly independent of the dashboard and proxy. A readable source is authoritative. An index is a derived view.
- For a bug fix, show the regression before the fix. For recall, include a nearby case that should return nothing. Check the wrong project, paused memory and absent permission separately.
- Build fixtures from scratch. `test/helpers/synthetic-replay.ts` shows how to construct streams and replies. Redacting names from a real recording isn’t enough.

## Review and release

Read the staged diff, including filenames. Don’t include logs, credentials, conversation data, request metadata, machine paths, generated files or private notes. Describe the user-visible change, evidence and what remains unverified. Resolve review threads before merging. Changes to storage, privacy or release behavior need a second review.

A merge doesn’t publish to npm. Review the exact package contents and test a clean global install, existing-user behavior, disconnect and both signed-in clients before release. Match the package version, lockfile, installation instructions, changelog and tag. Don’t publish from a contributor checkout or from a pull-request job.

For 0.4.0, signed-in client checks are deferred. The release notes distinguish synthetic hook tests from live client verification.
