# Usage Auto Resume

**Let Auto Resume handle the wait for usage limits to reset.**

A [Paseo](https://paseo.sh) plugin that automatically asks the same Codex, Claude, Antigravity, or OpenCode agent to continue unfinished work after a usage limit resets. Step away without coming back just to send “continue.”

[한국어](README.ko.md)

![Automatic resume reservations grouped by day, with extra instructions, a background agent, switches and recent activity](assets/auto-resume.png)

Actual Paseo web interface with sample reservations. Each row shows what is scheduled to continue or waiting for verification, and recent activity shows how earlier resumes ended.

- **Pick up in the same conversation.** When a supported agent stops at a usage limit, a resume is scheduled for you.
- **See what comes next.** Check upcoming resumes across providers and workspaces. Reservations survive daemon and plugin restarts.
- **Adjust when you need to.** Skip a resume, move it, add instructions for it, or resume right away.

## Requirements

- **Paseo daemon and app 0.16.0 or later**, with plugins enabled in **Settings → Plugins**.
- The provider CLI already signed in on the daemon host, or set up to use a [trusted gateway](#settings) whose billing you've confirmed. The host must be kept awake.
- **OpenCode 2.2.2 or later** for OpenCode agents.
- On Paseo 0.17+, a custom Antigravity command must include `acp`, as Paseo requires. Codex agents started under Paseo 0.16 need Codex CLI 0.121.0 or later to be reopened by Paseo 0.17+.

| Provider | Before sending |
| --- | --- |
| Codex | Checks that your ChatGPT subscription has usage left, also for a workspace access token (`CODEX_ACCESS_TOKEN`). |
| Claude | Checks that your claude.ai subscription has usage left. With a setup token (`CLAUDE_CODE_OAUTH_TOKEN`), which cannot read usage, follows the limit message. |
| Antigravity | Follows the limit message (no quota check). |
| OpenCode | Go: checks the Go usage windows. Free models: waits for the reset time OpenCode recorded with the free-usage limit. |

Through a [trusted gateway](#settings), Claude and Codex agents follow the limit message, because the plugin can't check the subscription behind the gateway. For a codex-lb gateway, it also checks the usage codex-lb reports when it can read it.

Agents billed through an API key or another billing route are not resumed. Neither are subagents created by another agent; their parent agent manages them.

## Install

```bash
paseo plugin install github:babo-jeonguk/paseo-usage-auto-resume
```

## Use

1. Open **Auto Resume** from the sidebar. The list stays empty until an agent hits a usage limit.
2. Keep using your agents as usual. When one stops at its limit, a resume appears in the list.
3. At the scheduled time, the agent is asked to continue in the same conversation.

Sending your own message to the agent, or archiving it, cancels its resume. So does the agent waiting for your permission when the resume is due.

In the list, each resume has:

- **Switch:** turn it off to skip this resume; turn it back on before its time to restore it.
- **+10m / time:** delay it by ten minutes, or select the time to enter another one.
- **Extra instructions:** add something to tell the agent with this continue. They are sent once.
- **Open:** go to the conversation.

The header switch turns every shown resume off or on together. **Recent activity** below the list shows how resumes ended in the last 24 hours.

A conversation with a resume also shows an **Auto Resume** button next to the message box. Use it to manage that resume without leaving the conversation, or select **Resume now** if the limit lifted early.

![The Auto Resume panel in a conversation stopped at its limit, with delay buttons, extra instructions and Resume now](assets/composer.png)

A resume waiting for verification means the plugin couldn't confirm your account or usage yet; it checks again at the time shown.

## Settings

Open **Settings → Plugins → Usage Auto Resume**; its settings are on the plugin's page.

![Settings with the background agents switch, and a switch and account for each provider](assets/settings.png)

- **Providers:** turn resumes on or off for each provider, including profiles such as `claude-main` or `codex-sub`. Turning one off cancels its pending resumes.
- **Trusted gateways** — A Claude or Codex provider shows this row when it has a suggested or saved address. Check **Configured endpoints** for a suggestion. If the row is missing, open **Advanced → Trusted gateways**, choose the provider and select **Add gateway**. Enter the full base URL including any custom path. Keep secrets out of the address. Confirm that the gateway bills through your subscription before you trust it. The plugin can't verify billing, and automatic resumes may incur charges. A shield with a check mark identifies trusted URLs. Open **⋯** to edit an address or remove trust. Removing trust cancels affected resumes at their next check.
- **Resume background agents:** off by default. Turn it on to include agents Paseo hides from its lists and agents in background workspaces; turning it off cancels their pending resumes.
- **Continue prompt:** see the message sent to the agent and replace it. **Reset to default** brings back the built-in one, which also asks the agent to resume its unfinished subagents.

## Update

```bash
paseo plugin update usage-auto-resume
```

## Remove

```bash
paseo plugin remove usage-auto-resume
```

This also deletes the plugin's settings. Reservations and recent activity stay in `plugin-data/usage-auto-resume` in your Paseo home (`~/.paseo` by default); delete that folder to remove them too.

## Your data

- The plugin reads your agents' state, their recent limit messages and when recent prompts were sent, your provider CLI sign-ins and OpenCode's local database and auth file on the daemon host.
- Codex, Claude and OpenCode Go usage checks contact the provider's account service and don't use any model turns. For a trusted codex-lb gateway, the check asks that gateway for its usage with the key configured for it; the key is never saved or logged. Sign-in tokens and OpenCode's Console or Go keys are never saved or logged.
- Free OpenCode models use the limit time OpenCode recorded in its local database.
- The daemon host keeps the agent ID and provider when the plugin records a session route or CLI conflict.
- Reservations, extra instructions and a changed continue prompt are stored on the daemon host. Extra instructions are deleted once sent.
- The continue message goes through Paseo to your existing agent, like a message you send yourself.

## More

[Behavior, data access and troubleshooting](docs/behavior.md) has the exact rules. To contribute, see [development and registry submission](docs/development.md). Ideas for more providers and handoffs are in [#3](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/3) and [#4](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/4).

## Credits and license

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md). Inspired by [chat-resume](https://github.com/panrafal/paseo-plugins/tree/main/chat-resume), [paseo-continuity](https://github.com/keefeere/paseo-continuity), [paseo-limits](https://github.com/ortschun/paseo-limits) and [paseo-defer](https://github.com/tomgrin10/paseo-defer).
