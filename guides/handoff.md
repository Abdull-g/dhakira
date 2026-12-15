# Carry a decision between Claude Code and Codex

[Install Dhakira](../README.md#install) first. This guide uses the same wallet and project in both tools. It works best with a short example you can recognize without saving the answer in a file.

## Fact extraction

Capture saves the conversation. Keyword recall finds the original words. Neither needs fact extraction, which uses a model to infer facts from eligible conversations. Check the source before relying on an inference.

- **Off (default):** decline external extraction if offered and press Enter at the on-device prompt. You can also decline proxy setup. Sharing is a separate choice.
- **On this device:** choose on-device extraction during setup. The first eligible job may download about 731 MB of model weights to `~/.cache/dhakira/extraction-models/`. Dhakira checks that cache first. The weights are separate from Dhakira and subject to [LiquidAI’s license](https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct/blob/main/LICENSE).
- **External:** if you opt in, Dhakira can send conversation text to the named provider and you may be charged. A missing configured key does not switch you to on-device extraction.

To change the local option, stop Dhakira and check `~/.dhakira/config.yaml`. Set `local: true` under `extraction:` with no `apiKey` entry to enable it. Remove the `local` setting to turn it off. Don’t combine the two options. Restart Dhakira to load the change. Turning extraction off doesn’t remove existing files.

## Before connecting

Close both clients and back up their settings somewhere private. Dhakira edits `~/.claude/settings.json` and `~/.codex/config.toml` for the whole account. It may change formatting or remove comments. A separate project folder doesn’t isolate the account. Use a separate OS account if other work must stay out of this wallet.

The dashboard and API use `127.0.0.1:4101`. The proxy listener uses `127.0.0.1:4100` even when you decline proxy routing. Keep both on loopback. If a port is occupied, identify the existing service before continuing. Don’t start a second copy.

If the tools aren’t connected, run these commands in a second terminal:

```sh
dhakira connect claude-code
dhakira connect codex
```

Inspect the two commands in each client. They should use the installed Node executable and Dhakira’s `dist/hooks/dhakira-hook.mjs` with `UserPromptSubmit` and `Stop`. In Codex, open `/hooks` and trust only the commands you recognize. Respect managed settings if your organization disables hooks.

### If connecting stops

- **Temporary installation:** `npx` can discard the command that a hook needs later. Use the linked installation in the [README](../README.md#install).
- **Custom location or link:** Dhakira expects the default client directory and a regular settings file owned by your account. Don’t change a managed configuration or redirect a profile just to connect.
- **Unrecognized command:** don’t approve a second copy. Review the existing entries against your backup. A previously installed command may still be active.
- **Interrupted settings update:** the new settings may already be active. Close the client and back up both files. If you can’t verify the extra staging name refers to the same file, leave both in place and ask for help. Never delete the client settings to clear a warning.

## Follow a decision

1. Open both tools in the same project. For a first example, choose an empty folder outside your other repositories. Pick a unique project name and a made-up decision.
2. In the [dashboard](http://127.0.0.1:4101), open **Connections & privacy → Review memory sharing**. Recalled text may reach the assistant’s provider. If you agree, tick the acknowledgment, select **Enable same-project sharing**, then **Recheck sharing status**. Trusting hook commands doesn’t give consent to share memory.
3. In Claude Code, say: *For Juniper-47, we chose SQLite because the app needs to work offline. Just acknowledge. Don’t write files.* Wait for a reply.
4. In **Source memory**, select **Refresh sources**. Open the turn. Check the tool, project and exchange. **Capture verified** means there’s a saved source, not that the other tool has seen it.
5. In a new Codex chat in that folder, ask: *Which database did we choose for Juniper-47, why, and what’s the source?* Look for SQLite, the offline requirement and a reference to the saved exchange. Keep the reference so you can check it before relying on the answer.

## Change a decision

Open the original Claude Code turn in **Source memory**, not the later Codex reply. Choose **Correct this source**. Write a complete replacement:

> For Juniper-47, we chose PostgreSQL because multiple editors now write to one shared database.

Select **Review impact**. Check the project, target and replacement. Select **Confirm this operation** once. If the result is partial or unclear, inspect the same operation using its ID before you retry. Don’t create a second correction to find out what happened to the first.

In a fresh Claude Code chat, ask “Which database did we choose for Juniper-47, why, and what’s the source?” again. Check the new reason and its source. You can still inspect the old exchange as history. A stale answer may also come from the open chat, a copied reply, client memory or project instructions. Check where it came from.

If the decision no longer applies and there’s no replacement, choose **Retire from automatic recall** instead. Review and confirm the target. Retirement keeps the exchange available locally.

## Find a missing answer

- **No new source:** run `dhakira status`. If `init` is still running, don’t start a second copy. Check the `Stop` hook, client trust, pause and capture exclusions. Wait for the reply to finish, then refresh. Don’t assume a skipped turn will be replayed.
- **Source present, context missing:** check the project and sharing status. An index update may be pending. Try **Preview memory for a prompt** with the project code or a distinctive term from the decision. A question with no words in common may miss.
- **Preview present, answer missing:** check `UserPromptSubmit` in the receiving tool. Open a fresh chat in the same folder. `dhakira doctor` measures a local request, not what the client did. If a recall request times out after 1.5 seconds, the chat continues without that context.
- **Unexpected private content:** close the tools and follow [Security](../SECURITY.md). Don’t paste the reply or a session log into an issue.

## Upgrading

This guide covers new 0.4.0 wallets. An in-place upgrade from 0.3.x or an older source checkout hasn’t been verified. Keep your current installation and wallet together. Don’t replace the global package, move the wallet, import history or clear a lock to force startup. An existing login item from an older installation may still start that version.

If you need to identify an older global install that doesn’t support `dhakira --version`, run `npm list -g dhakira --depth=0`. Check the [release notes](../CHANGELOG.md) for migration support before changing versions.

## Disconnect and uninstall

Close the clients. Before removing or moving the installation, disconnect the tools you connected:

```sh
dhakira disconnect claude-code
dhakira disconnect codex
```

Review the settings against your backups. Confirm the Dhakira commands are gone and unrelated settings remain. Disconnecting doesn’t restore comments or formatting. If the commands are still there, resolve that before removing the package.

If the service is running, request `dhakira stop`. Confirm shutdown in the original terminal and check `dhakira status`. If shutdown is uncertain, stop here. Don’t edit the wallet or remove a lock. Check separately for login services left by older versions.

To remove the command created by `npm link`, run `npm unlink -g dhakira`. This doesn’t delete `~/.dhakira/`, client history or provider copies. It isn’t a secure erase or a backup procedure.
