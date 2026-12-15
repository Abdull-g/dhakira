# Dhakira

[![standard-readme compliant](https://img.shields.io/badge/readme%20style-standard-brightgreen.svg?style=flat-square)](https://github.com/RichardLitt/standard-readme)
[![License: MIT](https://img.shields.io/badge/license-MIT-0366d6.svg?style=flat-square)](LICENSE)

Your AI, with memory.

Dhakira is a local memory engine for Claude Code and Codex. It keeps a record of your conversations on your machine, so you can pick up a project in either tool without explaining the same decisions twice.

Tell Claude Code why you chose SQLite. Open Codex in the same project a week later and ask, “Why SQLite?” With sharing enabled, Dhakira can bring the reason into the conversation and point you back to the original exchange.

Changed your mind? Correct the decision once. You can still read the old conversation without treating it as the current plan.

Your memory lives in a folder you own. No Dhakira account required.

## Table of Contents

- [Install](#install)
- [Usage](#usage)
- [Supported tools](#supported-tools)
- [How it works](#how-it-works)
- [Dashboard](#dashboard)
- [Privacy](#privacy)
- [CLI](#cli)
- [FAQ](#faq)
- [Contributing](#contributing)
- [License](#license)

## Install

You’ll need Git, Node.js with npm, and a terminal on macOS or Linux. Use Node.js 22.22.3 for these steps. Some dependencies may need native build tools. npm handles QMD, SQLite and the llama.cpp bindings. You don’t need to install them separately.

Use a clean account. Run `command -v dhakira` and `npm list -g dhakira --depth=0`. No command and an empty list are what you want. If either finds Dhakira or `~/.dhakira/` exists, stop here. [Check your setup](guides/handoff.md#upgrading) before linking a new command.

```sh
git clone --depth 1 https://github.com/Abdull-g/dhakira.git
cd dhakira
npm ci
npm run build
npm link --ignore-scripts
dhakira --version
```

`npm link` puts the `dhakira` command on your path. Keep the folder where it is. The command and your tool connections use files inside it.

## Usage

### Start Dhakira

```sh
dhakira init
```

For capture and keyword recall, press **Enter** at each optional prompt. You don’t need an API key or a separate model. Claude Code and Codex use their own sign-ins.

**Fact extraction is optional.** Choose on-device extraction only if you want Dhakira to process eligible conversations in the background. It can download [LiquidAI LFM2.5-1.2B Instruct](https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct) (about 731 MB) from Hugging Face when first needed. Its [model license](https://huggingface.co/LiquidAI/LFM2.5-1.2B-Instruct/blob/main/LICENSE) has commercial-use limits. [See your options](guides/handoff.md#fact-extraction).

`init` creates your memory folder, `~/.dhakira/`, and starts Dhakira in the foreground. Leave this terminal open. When the [dashboard](http://127.0.0.1:4101) is ready, open a second terminal.

### Connect your tools

Close your assistants and back up their [settings files](#supported-tools). Connecting changes account-wide settings. Hooks can save conversations locally before you turn on sharing.

```sh
dhakira connect claude-code
dhakira connect codex
```

Run the command for each tool you use. Reopen the tools in the same project. In each tool, review both Dhakira commands, `UserPromptSubmit` and `Stop`, before trusting them. In Codex, run `/hooks` to see them.

### Choose what to share

Open **Connections & privacy → Review memory sharing** in the dashboard. If you agree, tick the acknowledgment and choose **Enable same-project sharing**.

Setting up Dhakira, connecting a tool or opening the dashboard doesn’t turn on sharing. Enabling sharing won’t resume a paused wallet or start a stopped service.

### Pick up a conversation

In Claude Code, try this example:

> For Juniper-47, we chose SQLite because the app needs to work offline. Just acknowledge. Don’t write files.

After the reply, open **Source memory → Refresh sources**. Check that the exchange says **Capture verified** and belongs to the right project.

In a new Codex chat in the same folder, ask:

> Which database did we choose for Juniper-47, why, and what’s the source?

Compare the answer with the saved conversation. You can also [change the decision and switch back](guides/handoff.md#change-a-decision).

## Supported tools

- **Claude Code** uses hooks in `~/.claude/settings.json`.
- **Codex CLI** uses hooks in `~/.codex/config.toml`.

Use the default settings locations. Both clients need to allow hooks. You can use either tool on its own or connect both to the same wallet.

## How it works

At the end of an exchange, the `Stop` hook can save it locally. Dhakira indexes the words in the conversation. When you send a new prompt, `UserPromptSubmit` looks for relevant sources in the same project.

With your permission, Dhakira returns selected excerpts and references to the assistant. If the recall request times out after 1.5 seconds, the chat continues without that context.

## Dashboard

Open [127.0.0.1:4101](http://127.0.0.1:4101) while Dhakira is running.

- **Source memory** shows what you said, which tool you used and which project it belongs to.
- **Correct this source** lets you replace a decision. **Retire from automatic recall** tells Dhakira to stop bringing it up. Review the change before confirming. Both keep the original exchange.
- **Preview memory for a prompt** shows what Dhakira would prepare locally. It doesn’t send the preview to an assistant.

## Privacy

Your wallet stays on your machine. Text shared with an assistant may go to its provider. Optional external extraction can send conversation text separately. Secret filters can miss things.

Sharing applies across your wallet. Each request is scoped to a project. Two checkouts with the same Git remote can count as one project, so a separate branch isn’t a privacy boundary.

**Pause automatic memory** stops automatic capture and recall. You can still inspect saved sources, and your sharing choice stays the same. An exclusion blocks future captures in its scope. It doesn’t erase earlier records or prevent all recall of them.

Dhakira doesn’t offer secure erasure. Deleting one archive doesn’t remove every copy. Keep the dashboard and proxy on loopback. See [Security](SECURITY.md) for details and private reporting.

## CLI

```text
dhakira status       Check whether Dhakira is running
dhakira start        Start a stopped wallet in this terminal
dhakira start -d     Request a background start, then check status
dhakira stop         Ask the service running your wallet to shut down
dhakira doctor       Check how long a local lookup takes
dhakira reset        Unavailable. This command deletes nothing.
dhakira help         Show all commands
```

`stop` reports separately when the service has finished pending work and closed its resources. That doesn’t prove the process has exited or that it’s safe to modify the wallet. [Disconnect your tools before uninstalling](guides/handoff.md#disconnect-and-uninstall).

## FAQ

**Why didn’t the other tool remember?**

Sharing permission alone doesn’t tell you whether a conversation was saved, indexed, delivered or useful. Check the saved source first. Keyword search can miss a paraphrase, so try including a distinctive term like `Juniper-47`. [Trace a missing answer](guides/handoff.md#find-a-missing-answer).

**Can an old answer come back after a correction?**

Yes. Dhakira can change what it recalls from a source, but it can’t take back text already in a chat. Another conversation may also repeat the old answer without citing it. Open a fresh chat and check the reference.

## Contributing

[Open an issue](https://github.com/Abdull-g/dhakira/issues) for questions or bug reports. Use invented examples, never private conversations. Pull requests are welcome. Run the checks in [Contributing](CONTRIBUTING.md) and explain what changed for the user.

## License

[MIT](LICENSE) © 2026 Dhakira Contributors
