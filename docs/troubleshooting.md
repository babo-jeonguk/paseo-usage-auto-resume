# Troubleshooting

Check **Auto Resume** and **Recent activity** on the host running the agent. Search that daemon's log for `[usage-auto-resume]`.

## Missing or inactive reservation

| Symptom                                                   | Next action                                                                                                                                                                                                                               |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Empty list                                                | Check the provider switch and [agent eligibility](behavior.md#provider-and-agent-eligibility). An older stop may fall outside [startup recovery](behavior.md#startup-scan).                                                               |
| No overload retry                                         | Check Labs, billing and the [final error](behavior.md#labs-retry-after-a-provider-overload). Restart recovery only discovers limits.                                                                                                      |
| Reservation disappeared                                   | Look up its outcome in **Recent activity**. For older results check the log. After an [identity change](behavior.md#session-changes-and-claims), continue manually under the intended account. A new stop can create another reservation. |
| “You don’t have access to these controls” or no controls  | Ask someone who manages the host to check your account’s [permissions and reach](behavior.md#shared-paseo-hosts). A reservation missing from your list may belong to a conversation you cannot open.                                      |
| Saved reservations stalled after restart                  | Open **Auto Resume** to reconnect the daemon API. Keep the daemon host awake.                                                                                                                                                             |
| Codex send failed in a conversation started on Paseo 0.16 | Update Codex CLI to at least 0.121.0 so Paseo can reopen the session.                                                                                                                                                                     |

## Waiting for verification

The displayed time is the next check. Account verification concerns the active login or route. Usage verification concerns the provider's allowance or reset. Check the affected provider on the daemon host.

- **CLI login.** Confirm the configured launcher and profile. On Windows, move a `.cmd` launcher whose path contains `%` or `"` to a path without those characters. On macOS, check the daemon user's access to the selected Keychain item or fallback file and the login's expiry.
- **Claude setup token.** After a restart check that the same token is available to the daemon or provider. Replace a revoked or expired token with `claude setup-token`. Review [token binding](accounts.md#claude) before switching.
- **Claude token entered in Paseo.** Check the selected account and token in Paseo, not the default CLI login. The plugin cannot verify that token. Cancel a pending resume before switching only the token value.
- **Codex access token.** Check `codex login status` and workspace access. If the login works, check the [usage evidence Codex must return](accounts.md#codex).
- **OpenCode.** Use the logged reason to check the [session and credential source](accounts.md#opencode). Verify the daemon can read the database containing this session. A remote server or different data directory can put it elsewhere.

## Gateway problems

**Missing reservation or API billing cancellation.** Check the exact URL under the agent's own provider in **Settings → Plugins → Usage Auto Resume**. Verify the [route configuration](accounts.md#route-and-usage) and confirm subscription billing before trusting any address.

**Waiting for account verification.** Check the provider and URL, then reopen the agent with the intended settings and send a message manually. An existing reservation may lack the [session evidence](accounts.md#session-binding) required for automatic delivery.
