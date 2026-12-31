# Screenshot provenance

Captured from the real Paseo bundled web app with the Usage Auto Resume plugin, using Chromium through Playwright at a 1440 × 960 desktop viewport and an isolated daemon with demo workspaces.

| Screenshot                        | Captured          | Paseo  | Plugin                                                   |
| --------------------------------- | ----------------- | ------ | -------------------------------------------------------- |
| `auto-resume.png`, `composer.png` | November 17, 2026 | 0.16.0 | v1.4.0                                                   |
| `settings.png`                    | December 31, 2026 | 0.23.0 | After v1.5.1, with the Automatic, Manual and Off choices |

- `auto-resume.png` shows four reservations and the expanded recent activity. The states shown are scheduled, waiting for usage verification, with extra instructions, and skipped for a background OpenCode agent, grouped by day.
  - The first reservation was made by the plugin itself when the agent's Claude Code stopped at its limit.
  - The other three and the recent activity entries were seeded as demo data.
- `composer.png` shows that first conversation with its **Auto Resume** panel open. The limit notice is the one Claude Code itself wrote.
- `settings.png` shows the plugin settings, scrolled to show the background agents switch and each provider's choice. The providers `claude`, `claude-team`, `codex`, `antigravity` and `opencode` and their `example.com` accounts are demo configuration, and the pending reservations were seeded.

The only model request was the turn of the conversation in `composer.png`. It went to a local stand-in for the Anthropic API, which answered with a usage-limit error. No real account was used, and the CLIs' other outbound connections were refused. For the November captures, the plugin's account and usage check was replaced by a fixed "available" answer. No production conversation content, account emails or credentials are included. The screenshots are direct browser captures, and the displayed interface was not retouched. The browser reported no errors.
