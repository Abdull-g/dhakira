# Security and privacy

## Report privately

If a tool receives another project’s text, automatic capture continues while paused or a credential appears in output, close the clients and stop using the affected connection. Keep evidence local. Revoke any exposed credential with its issuer.

Use **Report a vulnerability** on the [Security page](https://github.com/Abdull-g/dhakira/security) if available. Otherwise, open an issue titled **Request a private contact** with no details. Wait for a private channel. Never post a vulnerability, real conversation or proof of disclosure in a public issue, pull request or attachment.

Include the affected versions, OS family, expected privacy boundary and the smallest example you can reproduce with invented data. Don’t attach wallets, private repository names, screenshots, transcripts, request headers, cookies, tokens or local paths, even privately.

## What the controls mean

- `connect` changes settings for the entire account. Review both commands before trusting them. Hooks run with your permissions. Capture can store turns before you enable sharing.
- Sharing lets a tool receive relevant context from the same project. Two checkouts with the same Git remote can count as one project. A branch or a new chat is not an isolation boundary.
- Context returned to an assistant can go to its provider. Optional external extraction can send text separately. Secret filters can miss unfamiliar formats. Check the original source before acting on a command or a request for access.
- Keep the dashboard, API and proxy on loopback. Don’t expose them through a tunnel or shared network. Other processes running as you may be able to access local data. Local storage doesn’t imply encryption.
- Pause holds automatic capture and recall. An exclusion affects future capture in the exact scope. A correction or retirement leaves the original evidence available. Nothing retracts text already delivered to a client.

## Stored data

Protect `~/.dhakira/`, client settings and transcripts, indexes and backups as private data. A malformed settings file may leave a timestamped backup next to the original. Treat that backup and any staging files left after an interruption as private too. Disconnecting, stopping and uninstalling do not erase these files or copies a provider may hold.

There is no verified secure erase, restore or in-place migration from earlier versions. Don’t remove individual archives, clear ownership locks or copy a running wallet as a recovery procedure. See [setup and removal](guides/handoff.md) for safe next steps.
