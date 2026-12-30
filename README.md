# Usage Auto Resume

**Let Auto Resume handle the wait for usage limits to reset.**

If Codex, Claude, Antigravity or OpenCode hits a usage limit in the middle of a task, you can step away. This [Paseo](https://paseo.sh) plugin asks the same agent to pick up where it left off, so you don’t have to come back just to type “continue.”

[한국어](README.ko.md)

![Auto Resume in Paseo with reservations grouped by day and recent activity](assets/auto-resume.png)

_Paseo web app with sample reservations._

## How it works

The plugin schedules a resume in the same conversation. **Auto Resume** groups upcoming resumes by day across providers and workspaces.

- **Step away.** You can close the app. Keep the computer running the Paseo daemon awake. Reservations survive daemon and plugin restarts.
- **Come back early.** Send your own message to cancel the pending resume, or choose **Resume now** if the limit has already lifted.

You can also have a provider's resumes [wait for your decision](#settings) instead of continuing by themselves.

At the scheduled time, the plugin checks whether it can send the message. If the agent needs your approval or input, the resume is canceled. Archiving the agent also cancels it.

## Requirements

- **Paseo app and daemon 0.18.2 or later** with plugins enabled in **Settings → Plugins**.
- Sign in to the provider CLI on the daemon host or configure a [trusted gateway](#trusted-gateways) for Claude or Codex.
- **OpenCode 2.2.2 or later** for OpenCode agents.

| Provider    | Before sending                                                                                                                                                                                                                                                                                                                                |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex       | Checks remaining ChatGPT usage, including for workspace access tokens.                                                                                                                                                                                                                                                                        |
| Claude      | Checks remaining claude.ai usage. If Claude confirms that a [setup token](docs/accounts.md#claude) cannot read the profile, the plugin follows the limit notice instead. It does the same for an [OAuth token stored in Paseo](docs/accounts.md#accounts-added-in-paseo), which it cannot read. Other verification failures delay the resume. |
| Antigravity | Follows the limit notice without a quota check.                                                                                                                                                                                                                                                                                               |
| OpenCode    | Checks Go usage. For free models, uses the free-usage limit and reset information recorded by OpenCode.                                                                                                                                                                                                                                       |

The plugin excludes known API billing routes. Parent agents manage their own subagents. See [account verification](docs/accounts.md) for supported sign-ins and exceptions.

Include `acp` in custom Antigravity launch commands.

If you still have Codex conversations started on Paseo 0.16, reopening them requires Codex CLI 0.121.0 or later.

## Install

Run on each machine hosting agents you want to resume.

```bash
paseo plugin install github:babo-jeonguk/paseo-usage-auto-resume
```

Open **Auto Resume** in the sidebar. An empty list is normal when nothing is scheduled. Keep using your agents as usual.

If you share the host with others on Paseo 0.23 or later, they see the reservations of the conversations they can open. People who can send messages there can also change those reservations and resume early. Only people who manage the host can change the plugin’s settings. See [shared hosts](docs/behavior.md#shared-paseo-hosts).

## Manage resumes

If you see **Waiting for account verification** or **Waiting for usage verification**, the time shown is the next check. The plugin waits for verification before sending.

| Action                     | In Auto Resume                                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skip this resume           | Turn off its switch. You can turn it back on before it's due.                                                                                                                   |
| Decide on a waiting resume | Turn it on before its time. Afterwards, use **Resume now** in the conversation, or select **Dismiss**.                                                                          |
| Change several at once     | Use the header switch for all pending resumes shown.                                                                                                                            |
| Resume later               | Select **+10m** or choose a time. Changing the time turns the resume on.                                                                                                        |
| Add a one-time message     | Add **Extra instructions** to the reservation.                                                                                                                                  |
| Return to the conversation | Select the arrow on a reservation or in **Recent activity**, when available. Your sidebar filters stay as they are, so the conversation may open without appearing in the list. |
| Check what happened        | Expand **Recent activity** for results from the last 24 hours.                                                                                                                  |

In the conversation, select **Auto Resume** beside the message box. If your limit lifted early, select **Resume now** and confirm. This also works when the switch is off. Required account and usage checks still apply.

![Conversation controls for changing the time, adding instructions and resuming now](assets/composer.png)

## Settings

Open **Settings → Plugins → Usage Auto Resume**.

![Background agent and provider settings in Paseo](assets/settings.png)

- Under **Automatic resume**, choose what each provider or profile does after a usage limit. Changing to **Manual** also moves its pending resumes that are on to **Waiting for you**. Retries after a provider overload stay automatic.

  | Choice                  | After a usage limit                                                                                                                                      |
  | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | **Automatic** (default) | The resume continues at its scheduled time.                                                                                                              |
  | **Manual**              | The resume is listed as **Waiting for you**. Turn it on before its time to resume then. After that time nothing is sent until you select **Resume now**. |
  | **Off**                 | No resume is made, and pending ones are canceled.                                                                                                        |

- **Resume background agents** is off by default. Enable it to include hidden background agents and agents in background workspaces. Turning it off cancels their pending resumes.
- **Continue prompt** sets the message for usage limits. **Reset to default** restores the request to continue unfinished work, including unfinished subagents. The plugin sends only to the parent agent.

### Trusted gateways

**Verify subscription billing before trusting a gateway.** The plugin cannot verify billing behind a gateway, and automatic resumes may incur charges. Trusted gateways follow the limit notice. For codex-lb, the plugin also checks usage when available.

1. Under the Claude or Codex provider, check **Trusted gateways → Configured endpoints**. A suggestion alone grants no trust.
2. If the address is missing, open **Advanced → Trusted gateways**, choose the provider and select **Add gateway**. Enter the full base URL including any custom path. Leave out secrets.
3. Select **Trust** for that provider. Use **⋯** to edit or remove trust. Removal cancels affected reservations at their next check.

### Labs

**Retry after a provider overload** is off by default. Enable it for up to three retries per overload sequence on Codex, Claude and Antigravity. Retries use a fixed prompt. Turning it off cancels pending overload retries.

Some Antigravity versions can report an earlier failure after a successful reply and trigger more retries. See [overload behavior](docs/behavior.md#labs-retry-after-a-provider-overload).

## Privacy and billing

- **Local access.** The plugin reads agent state, recent limit messages, prompt times and CLI sign-ins. For OpenCode it also reads the local session database and, when needed, the authentication file.
- **Storage.** Reservations, extra instructions, settings, recent activity and route conflicts are stored on the daemon host. Extra instructions are deleted from the reservation after sending. The plugin never saves or logs sign-in tokens, gateway keys or OpenCode keys.
- **Network and costs.** Account checks can contact providers without using model turns. When checking usage through a trusted codex-lb gateway, the plugin sends that gateway its configured key. Paseo sends the continue message and extra instructions to your existing agent. Resumed work can use tools and incur charges.

## Update and remove

To update, run the following command on the daemon host.

```bash
paseo plugin update usage-auto-resume
```

To remove the plugin and its settings, run the following command.

```bash
paseo plugin remove usage-auto-resume
```

To also erase reservations, recent activity and route conflicts, delete `plugin-data/usage-auto-resume` under your Paseo home (default `~/.paseo`).

## Help and contributions

[Troubleshooting](docs/troubleshooting.md) · [Reservation rules and data access](docs/behavior.md) · [Development](CONTRIBUTING.md) · [Architecture](docs/architecture/architecture.md) · [Issues](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues)

## Credits and license

[MIT](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md). Inspired by [chat-resume](https://github.com/panrafal/paseo-plugins/tree/main/chat-resume), [paseo-continuity](https://github.com/keefeere/paseo-continuity), [paseo-limits](https://github.com/ortschun/paseo-limits) and [paseo-defer](https://github.com/tomgrin10/paseo-defer).
