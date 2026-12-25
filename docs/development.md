# Development and registry submission

[English README](../README.md) · [한국어 README](../README.ko.md)

## Local development

The plugin requires Paseo daemon and app **0.16.0 or later**; its manifest rejects older hosts. The development dependencies are pinned to the newest supported SDK line (0.22), whose types include APIs Paseo 0.16 lacks; run the E2E on 0.16 too before relying on a new one.

The `Paseo release` workflow checks npm every day at 18:00 KST. The first beta or release of a Paseo line newer than the `@getpaseo/plugin` pin opens one `paseo-release` issue for that line, mentioning the repository owner; later betas of the line and its `.0` release are comments on that issue, and patch releases are ignored. The pull request that prepares the plugin for the line closes it. `npx tsx scripts/watch-paseo-release.ts --dry-run` prints what it would post.

Use `npm run test:focus -- <test files>` for focused runs (for example, `shared/prompt.test.ts`); see [verification rules](../AGENTS.md) for the development workflow. Both load `server/accounts/test-home.ts` first, which hides your own Claude and Codex homes, credentials and gateway settings from the tests. Type checking caches results in `.cache/typescript/`; delete that directory to reset the cache.

```bash
npm ci
npm run check
paseo plugin install "$PWD"
```

`npm run check` runs TypeScript checking, the Node test suite and lint. `npm run test:native` runs the account check against an installed CLI selected by `NATIVE_CLI=claude` or `NATIVE_CLI=codex`, using fixture logins in a temporary home; CI runs it on Linux and Windows for Claude Code (native installer and npm) and Codex (npm: a pinned release through the full check, and the latest release started and stopped only, since it does not answer a fixture login).

`e2e/` holds a by-hand end-to-end simulation. It installs the plugin from GitHub (or a local checkout with `--source file://…`) into an isolated real Paseo daemon and drives limit stops, reservations, Resume now, the tick, cancellations, the startup scan, background agents, restart recovery, a rollback and, with `--upgrade-cli`, reservations carried across a Paseo upgrade, with the real Claude Code, Codex, Antigravity and OpenCode CLIs against local fake model APIs, on Linux and Windows. OpenCode needs 2.2.2 or later and its own `--opencode` binary. Run it before a release or after a Paseo upgrade; see [its README](../e2e/README.md).

After changing an installed directory plugin:

```bash
paseo plugin reload usage-auto-resume
```

Plugin logs use the `[usage-auto-resume]` prefix in the daemon log. Paseo compiles the TypeScript entry points; no separate application build is required. Runtime imports use Paseo's host-provided modules.

## How the plugin works

`server/` runs in the Paseo daemon, `client/` in the app, and `shared/` holds what both have to agree on: requests, settings, the built-in prompt and the rules for a reservation's time. The entry files register the plugin with Paseo: `index.server.ts` its hooks, requests and settings, `index.client.tsx` its screens.

When a turn ends, the plugin decides what ended it. If a limit or an overload did and the agent qualifies, it checks the account where the provider lets it and saves a reservation. At the due time it checks the agent, the account and the settings again and sends the continue if they still allow it. [Behavior](behavior.md) is the exact contract for each step; this page says where each part lives.

| Folder | What it is about | Change it when |
|---|---|---|
| `server/` | The resumer, which connects the parts below and decides when a stop gets a reservation, and the feed that tells clients that something changed | The parts have to work together in another way |
| `server/stops/` | What an ended turn proves: a stop at a limit, a stop at an overload, or an ordinary end | A provider words a notice differently, or a turn end is judged wrongly |
| `server/reservations/` | What a reservation holds, how it may change, how it is stored and sent, and the record of how it ended | A rule for keeping, moving, canceling or sending a reservation changes |
| `server/accounts/` | Which CLI, login and route a provider means, and what its account has left | A CLI changes its login, configuration or usage answer, or a rule for trusted gateways changes |
| `server/session/` | What an agent's session was opened with, and whether that still holds | What has to be remembered of a session changes |
| `server/paseo/` | What the plugin asks of Paseo about agents, timelines and providers, and how it sends a continue | Paseo answers one of these differently, or the plugin has to ask something new |
| `client/reservations/` | The Auto Resume screen and a conversation's button and popover: what they show of a reservation and how they change it | A reservation is shown, worded or edited differently |
| `client/settings/` | The settings screen: its switches, the continue prompt and the trusted gateways, and how a change is saved | A setting is shown, edited or saved differently |
| `client/common/` | What both draw in the same way, and the names of the caches they share | Both have to change together |

Within `server/`, a file imports only from its own folder, from server folders below it in this table, and from `shared/`. Within `client/`, a file imports only from its own folder, from `client/common/`, and from `shared/`, so `reservations/` and `settings/` never import each other. Lint holds this, tests and type-only imports included; the order is the list at the top of `eslint.config.mjs`, where a new folder gets its place. A test sits beside what it tests. Tests of whole flows sit in `server/`, and so do the OpenCode reader's, which share their fixtures with OpenCode's flows.

These principles explain most of the code:

- **What was read may be out of date.** Reads take seconds, and meanwhile the user, another hook or the tick can change the same reservation. A change is therefore decided inside the write that stores it, against the reservation stored then, and it applies only to the one it was meant for.
- **The plugin keeps its own queue.** Paseo gives a plugin access to agents only inside hooks and requests and has no scheduling API ([plugin reference](https://paseo.sh/docs/plugins/reference)), so reservations are saved and a timer looks for due ones. A hook or a request uses the connection it came with, and most of them also hand it over for the timer. A tick takes the one handed over last when it starts and uses it for all its reservations; only the sweep for the background switch takes the latest again before each agent.
- **Paseo stands behind one interface.** `server/paseo/paseo.ts` names what the plugin asks about agents and providers, with one adapter for Paseo's API and one scripted by tests. Test a part through its own interface with the scripted one, and a whole flow through the resumer with the real adapter.
- **One interpretation, separate readings.** Suggesting a gateway, opening a session and checking an account interpret a provider's configuration with the same code, but each reads it at its own time, place and environment, so no reading stands in for another. Only `server/accounts/provider-config.ts` follows a provider's `extends` chain. A check combines the provider's configuration as it is now with what the plugin remembers of the agent's own session.

In the app, the Auto Resume screen and the conversation's popover show the same reservations and share the code that changes them and that keeps an open editor. The editor belongs to the surface rather than to the row, so a row that is drawn again loses nothing. The change feed says only that something changed; each surface then reads its lists again. An agent's project and workspace come from the live agent and are never saved with a reservation. What the interface calls **extra instructions** is `note` in the code, the requests and the stored file.

The settings screen edits two documents, kept apart so that either can fail without the other: `providers` (which providers resume, background agents and trusted gateways) and `resume` (the continue prompt and Labs). `client/settings/settings.tsx` is the screen and its provider switches, and `client/settings/resume-settings.tsx` is the part for the second document. `shared/settings.ts` says what both hold. A save replaces a whole document, so every change goes through `client/settings/settings-edits.ts`, which keeps the other values and lets Paseo refuse the save when another client changed the document first. The daemon acts on a change only once it is saved.

The plugin suggests a gateway but never trusts one by itself, because it cannot verify the subscription behind it. A suggestion comes from the provider's own configuration alone (`server/accounts/providers.ts`), without contacting the gateway or an account, and only the user's confirmation of that exact address saves it. `client/settings/gateway-panels.tsx` places the gateways on the screen, `client/settings/gateway-settings.tsx` draws those of one provider, and `client/settings/gateway-edit.ts` decides what an unfinished edit may trust, replace or remove.

## Adding a provider

Add the CLI to `USAGE_SOURCES` in `shared/settings.ts`. The type check then fails at each place that has to decide something for it:

- `server/accounts/subscription.ts`: its account and usage check, which gets a file of its own in that folder
- `server/accounts/providers.ts`: the email it is signed in with
- `server/stops/overload.ts`: its overload errors
- `server/resumer.ts`: whether an idle agent can have stopped at a limit
- `client/settings/settings.tsx`: its name

The type check does not cover limit notices, because `server/stops/limit.ts` recognizes them by their text or error code. Add the CLI's real notices there, each with a test. See [#3](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/3) for the providers planned.

## Registry submission

The official [Paseo registry](https://github.com/getpaseo/plugins#submit-a-plugin) accepts a public GitHub source without an npm release. Submit this repository using the [submission form](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml). Review pins the artifact to an exact commit; acceptance is decided by the registry maintainers. Direct GitHub installation and a registry listing are separate.

[`OVERVIEW.md`](../OVERVIEW.md) is included for the listing page. Actual-interface screenshots are shipped in [`assets/`](../assets/README.md) and declared in the manifest's `media` field. Follow the current [publishing guide](https://paseo.sh/docs/plugins/publishing) and [review policy](https://github.com/getpaseo/plugins/blob/main/REVIEW.md#images-and-media) when submitting. Check that the overview, assets and runtime files are included in the artifact.

## Planned work

- Support more providers, using Paseo usage information where available: [#3](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/3).
- Explore continuing a limited task on another selected provider: [#4](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/4).

Feedback and contributions are welcome on these issues. Real provider limit notices are useful; remove private conversation content and credentials before sharing.

## Implementation references

Reset parsing draws on [panrafal's chat-resume](https://github.com/panrafal/paseo-plugins/tree/main/chat-resume) and [paseo-continuity](https://github.com/keefeere/paseo-continuity). Usage-window selection follows [paseo-limits](https://github.com/ortschun/paseo-limits); the persistent queue was inspired by [paseo-defer](https://github.com/tomgrin10/paseo-defer). The interface follows Paseo settings and the alarm-list pattern in the iOS Clock app.

Windows launches follow Node's documented rule that `.bat` and `.cmd` files start only through a shell ([child_process](https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows), enforced since the [April 2024 security releases](https://nodejs.org/en/blog/vulnerability/april-2024-security-releases-2)); the `cmd.exe` switches and quoting follow [`cmd`](https://learn.microsoft.com/windows-server/administration/windows-commands/cmd), and lookup follows `PATH` and `PATHEXT` order as `cmd.exe` does. The login directories come from the CLIs themselves: `configDirectory` in `claude auth status --json` (observed in Claude Code 2.1.306 and 2.1.308) and `codexHome` in the Codex app server's `initialize` response (observed in 0.152.1 and 0.163.0).

Claude credential-store selection follows the [official authentication guide](https://code.claude.com/docs/en/authentication#credential-management). The macOS account-specific and legacy Keychain lookup behavior references [Paseo v0.12.0's usage source](https://github.com/getpaseo/paseo/blob/v0.12.0/plugins/claude-usage-source/server/usage.ts#L298). Store override precedence was also checked against Claude Code 2.1.303's native selector. Credential tests inject the OS boundary; the Claude limit scenarios exercise the macOS reader with fixture Keychain records even on Linux. Actual macOS permission dialogs and locked-Keychain behavior still require a Mac host to validate.

See [third-party notices](../THIRD_PARTY_NOTICES.md) for attribution and license details.


## Overload retry development

Only a final capacity failure counts as an overload. `server/stops/fixtures/overload-*.json` keep real CLI output collected against fake APIs, with the CLI version in each file. An overload and a limit change a waiting reservation by separate rules, because an overload leaves one that still applies as it is, while a limit works out its time again. [Behavior](behavior.md#labs-retry-after-a-provider-overload) says which ones still apply.

`e2e/fake-models.mjs` supports `mode: "overload"`, and for Claude `mode: "overload-stream"`. `node e2e/claude-overload-capture.mjs --out <dir>` runs Claude Code alone against it through each of its overload end paths (no retries, default retries, an overload inside a stream, repeated 529s) and records the final message of each; rerun it on a new Claude Code version before relying on the detection rule. `node e2e/e2e.mjs --overload 1` with the usual CLI/root/suite flags copies this checkout into the run directory before installation, patches only that copy's account reader and outcome logging, and collects fixtures into `--out`. It skips the release upgrade/rollback suite. The overload suite checks Labs off, scheduling, Resume now with the fixed prompt and note, completion cleanup, and immediate Labs-off cancellation through the real settings RPC. It exits nonzero on any failed check, including upstream F1 replay; it does not pretend replay is a successful completion. Model traffic remains local and credentials remain synthetic. CLI retry environment overrides belong only to this harness.
