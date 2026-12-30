# Developing the plugin

Use the [reservation rules](behavior.md) to determine the expected outcome and the [review standards](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/CODING_STANDARDS.md) to evaluate a change.

## Local development

From the plugin checkout, with a [supported Paseo installation](../README.md#requirements), run

```sh
npm ci
npm run check
paseo plugin install "$PWD"
```

Paseo compiles the entry points and provides runtime modules. After editing an installed checkout, run `paseo plugin reload usage-auto-resume`. Find plugin messages under `[usage-auto-resume]` in the daemon log.

## How the plugin works

```text
Paseo app (client/)                  Daemon (server/)
  Reservation views --- requests ---> Resumer <--- hooks and timer
  Settings editor ----- saved edits ->    |
  Open views <------- change signal ------+
                                          |
                         +----------------+----------------+
                         |                |                |
                       stops/         accounts/      reservations/
                    classify turn   verify route     own saved state
```

The arrows show runtime interactions. The [lint configuration](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/eslint.config.mjs) defines import direction. Give new folders a place there. Keep agreements between the app and daemon in `shared/`.

### Choosing where to change a rule

- **Provider output.** Interpret the final turn in `server/stops/`. Keep provider-specific evidence separate from the decision to reserve.
- **Account checks.** Interpret provider configuration in `server/accounts/`. How a provider's command, environment or added account is resolved belongs in `server/accounts/provider-config.ts`. For changes to it, run the [two-account Codex simulation](../tests/simulation/README.md#suites) on the newest pinned Paseo as well as the minimum-version smoke run. A suggestion, session opening and delivery can see different environments. Share interpretation across them and retain session evidence in `server/session/`. For delivery, the account reading decides whether a later identity reading is needed and how to judge it. Delivery places it between the live checks and the claim.
- **Reservation changes.** Coordinate hooks and requests in the resumer. Paseo lacks a reservation scheduler, so the daemon keeps its own persistent queue. Decide whether an update still applies inside the write in `server/reservations/`. Another event may have replaced the reservation while a check was running. Derive what a stop proves there too, and judge a repeated stop against the pending reservation inside the write.
- **Host integration.** Isolate Paseo API changes in `server/paseo/`. Its adapter selects the background connection; `index.server.ts` owns the order of startup, hooks and requests. Use the scripted interface for isolated tests and the real adapter through the resumer for whole flows.
- **Account access.** Declare who may call a request where `index.server.ts` registers it. What the calling account may read or change is decided in `server/paseo/access.ts`, the only place that names Paseo permissions. Confirm outside the write queue, so that a slow account cannot hold up hooks and ticks. The account asks again when a write confirmation expires. Offer it the decision where the change takes effect: after the row read of **Resume now**, inside the queued write of an edit. See [shared hosts](behavior.md#shared-paseo-hosts).
- **Reservation UI.** Both views in `client/reservations/` reload after a change signal. Keep the editor on its owning surface so redrawing the same reservation preserves the draft. Close the editor when a different reservation replaces it. See [editing rules](behavior.md#editing-a-reservation) for time changes. Resolve project and workspace from the live agent. The UI calls the stored `note` **extra instructions**.
- **Settings.** In `client/settings/`, edit only the affected settings document. Paseo replaces the whole document on save. Preserve unrelated fields and the revision needed to detect conflicting edits. Keep provider and prompt settings independently usable if one fails to load.

### Adding a provider

Start with `USAGE_SOURCES` in [shared settings](../shared/settings.ts). Follow type errors to supply the provider-specific decisions. Type checking cannot establish which notices qualify. Capture real output with credentials and conversation content removed, then test both qualifying and similar unrelated notices. Define the [billing and verification rules](accounts.md) before enabling delivery.

## Choosing a check

Follow the [verification rules](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/AGENTS.md). Place tests beside the behavior they exercise and whole-flow tests in `server/`. A suite that runs scenarios in a process of their own and needs `tests/support/` belongs in `tests/`. The normal suite isolates provider homes from personal credentials. CI repeats the checks across pinned Paseo and provider versions. To reproduce one of its lanes or move a version, see [testing across versions](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/docs/testing.md).

| Change | Additional evidence |
| --- | --- |
| CLI discovery, launch or login | Run `NATIVE_CLI=claude npm run test:native` or select `codex`. The installed CLI uses fixture logins in a temporary home. Check platform-specific behavior on the target OS. |
| Paseo integration or release | Run the [end-to-end simulation](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/e2e/README.md). The development SDK may expose APIs missing from the minimum supported host. Exercise that host before relying on a new API. |
| Upgrade compatibility | Use the [upgrade check](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/e2e/README.md#upgrade-check) to carry reservations across host versions. |
| Desktop or mobile app behavior | Complete the [native app sign-off](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/docs/native-app-testing.md) for the commit and Paseo version. |
| Overload detection | Compare final errors with the versioned [fixtures](../server/stops/fixtures/). For Claude, capture retry and streaming paths with `node e2e/claude-overload-capture.mjs --out <dir>`. |

For an overload simulation, add `--overload 1` to the usual local E2E command. It instruments a copy of the checkout and collects fixtures under `--out`. Run upgrade and rollback separately. Historical error replay counts as failure. Keep CLI retry overrides confined to the harness.

Fixture credentials cannot reproduce macOS Keychain permission dialogs or a locked Keychain. Verify those on a Mac. For launcher and credential changes consult the [Node Windows shell rules](https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows), [cmd quoting rules](https://learn.microsoft.com/windows-server/administration/windows-commands/cmd) and [Claude credential guide](https://code.claude.com/docs/en/authentication#credential-management).

## Registry submission

Use the [registry submission form](https://github.com/getpaseo/plugins/issues/new?template=submit-plugin.yml) with the public GitHub source. The registry pins a commit and does not require an npm release. Direct installation does not establish registry acceptance.

Check the artifact for runtime files, [listing](../OVERVIEW.md) and [screenshots](../assets/README.md) declared in the manifest. Follow the [publishing guide](https://paseo.sh/docs/plugins/publishing) and [media policy](https://github.com/getpaseo/plugins/blob/main/REVIEW.md#images-and-media).
