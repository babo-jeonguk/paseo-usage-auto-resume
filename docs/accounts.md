# Account and route verification

Use these rules to decide whose usage applies to a [reservation](behavior.md#scheduling-a-limit). A saved subscription cannot authorize a different billing route.

```text
Active route
  +-- API or other external billing --> exclude
  +-- unknown ------------------------> wait for verification
  +-- direct -------------------------> apply provider rules
  +-- trusted gateway ----------------> verify session binding and trust
```

[Codex](#codex) | [Claude](#claude) | [Antigravity](#antigravity) | [OpenCode](#opencode) | [Trusted gateways](#trusted-gateways)

## Route selection

Use the CLI's active authentication method when it distinguishes the routes. Check configuration separately for overrides and credentials the report cannot distinguish. An unavailable report delays verification. A later confirmation of API billing cancels the reservation.

| Provider | Route exclusions before probing |
| --- | --- |
| Codex | `OPENAI_BASE_URL` |
| Claude | `ANTHROPIC_AUTH_TOKEN` or `ANTHROPIC_BASE_URL`, except when the base URL is trusted |
| Antigravity | `GEMINI_API_KEY`, `AGY_ADC_AUTH` or `GOOGLE_GEMINI_BASE_URL` |

OpenCode uses the selected model. Only Claude and Codex support [trusted gateways](#trusted-gateways).

### Accounts added in Paseo

On Paseo 0.23 and later, each Claude or Codex account you add has its own provider ID. For **CLI login**, the plugin uses the same default, managed or custom folder as the provider. A child provider inherits ordinary environment and command settings, not its parent’s account selection. An environment value on the account itself takes precedence over its account settings. An unreadable login leaves the provider listed without an email; the plugin does not look in a different folder for one.

An account set to **API key** uses API billing, even if its folder also contains a subscription login. A Claude base URL follows the [trusted gateway rules](#trusted-gateways): it is API billing unless that exact address is trusted for that provider. A Codex base URL entered in Paseo is an environment override, not a supported trusted gateway.

For a **Claude OAuth token entered in Paseo**, the plugin can see the configured source and whether a token is stored, but cannot read the token, verify its validity or check its quota. On a direct route it follows the limit notice: a stated reset plus the usual grace period, or the usual bounded retries if the notice has no reset. **Resume now** can continue without a quota reading. The reservation is tied to the provider’s visible token slot, folder, route and model, not to a verified person or token. Replacing only the hidden token is not detectable. Turn off or cancel a waiting reservation before replacing that token if you do not want it to resume with the replacement. A different visible source, folder, route, provider or model cannot authorize the old binding.

Repair invalid account settings in Paseo. An unreadable account or invalid selected directory does not make the default login a substitute. Providers without account settings keep the previous account and reservation rules.

### Automation tokens

Automation tokens (`CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, and `CODEX_ACCESS_TOKEN` or a token persisted by `codex login --with-access-token`) draw on the subscription and are resumed. For tokens supplied through the environment, probes need the token's value: the one captured when the agent's session opened is kept in memory only. Reservations store a one-way fingerprint of each token instead. A check that verifies the reservation's account saves the session it used, so a token rotated for the same Codex seat replaces the saved fingerprint. After a restart, a token from the daemon environment or provider configuration is used only when its fingerprint matches the saved one. Otherwise the route waits for account verification. A session opened before the plugin loaded has no saved fingerprint, so its checks use the daemon and provider environment as they are, like any other credential there. A reservation saved by an older version has no fingerprint, so its token is treated as unavailable.

## Codex

Codex reads account, config and auth-method status from Codex's app-server, the same one Paseo runs Codex agents on, without refreshing the login. The auth method decides the route: an API key is API billing. A ChatGPT login and an access token are subscriptions. No method, or one Codex will not report, waits for verification. `CODEX_API_KEY` excludes nothing, because that app-server ignores it. An API key Codex actually uses, such as one saved by its login, is reported as one. A non-OpenAI model provider or a provider override is API billing, except a trusted gateway.

- **ChatGPT login:** when usage is needed, it queries the exact ChatGPT workspace's usage. Account/workspace and model scope are bound to the reservation. The login is read from the home Codex reports for itself. A Codex that reports none falls back to `CODEX_HOME`, then `.codex` in the user profile on Windows or in `HOME` elsewhere.
- **Access token** (a personal access token or a legacy agent-identity token, from the environment or persisted): Codex reads the rate limits in the same app-server session and attaches the token itself. No login file is read and no token reaches the plugin's own requests. The account must be a ChatGPT account with a plan. The backend's explicit usage permission decides when it gives one. Otherwise the stopped model's bucket, else the `codex` bucket, has its five-hour and weekly windows judged like a ChatGPT login's. No usable window, a refused request, a missing workspace or user, or a workspace other than the one Codex routes to waits for usage verification. The workspace and user, not the token, are bound to the reservation with the model, so rotating a token for the same seat keeps it and another user cancels it.

## Claude

Claude checks `auth status --json`, whose authentication method decides the route. An API key, a cloud provider (Bedrock, Vertex or Foundry, judged as Claude judges the switch's value, so `0` or `false` stays off) or another authenticated method outside the two cases below counts as API billing. Not logged in or unreadable waits for verification. `ANTHROPIC_AUTH_TOKEN` is excluded before the check because the report shows it as a setup token, and `ANTHROPIC_BASE_URL` because the report omits it. A trusted gateway is decided before both.

- **Setup token supplied through the environment** (`oauth_token`): only the token's own value is checked, never a saved login, starting with the OAuth profile. A 403 with `oauth_scope_insufficient` validates the token without permitting a usage read. Follow [notice-based scheduling](behavior.md#scheduling-a-limit) and skip quota checks even for **Resume now**. The token's fingerprint and the model are bound to the reservation, so replacing the token cancels it. A token that can read the profile is verified like a claude.ai login below, account and organization coming from the profile alone. A revoked or invalid token, any other answer or a network failure waits for account verification, also at due time.
- **claude.ai login:** verifies the OAuth profile against the account and organization `auth status` reports. When usage is needed, it reads subscription usage. Account/organization and model scope are bound to the reservation. On macOS it reads the selected profile's Keychain item, with a two-second timeout per lookup, then its same-profile `.credentials.json` fallback if the item is unavailable. `CLAUDE_CONFIG_DIR` selects separate stores. The CLI's `CLAUDE_SECURESTORAGE_CONFIG_DIR` override, including an empty value selecting the default store, is also honored. Without either override, the credential file is the one in the configuration directory `auth status` reports, else `.claude` in the user profile on Windows or in `HOME` elsewhere. It never searches another profile to find a working token. Missing, unreadable or expired credentials wait for verification.

## Antigravity

No quota probe or account binding applies. Unreadable configuration delays verification. After the route and agent checks, both automatic delivery and **Resume now** can send without a usage lookup. See [overload replay](behavior.md#labs-retry-after-a-provider-overload).

## OpenCode

The plugin does not check OpenCode's version. It requires the agent's own session to be in OpenCode 2's session store in OpenCode's database. The plugin never reads OpenCode 1's own storage, and a session migrated into OpenCode 2 is judged by the records OpenCode 2 now writes for it. A server reached on another host through `PASEO_OPENCODE_SERVER_URL`, or one using another data directory, is not trusted and waits for verification. An unreadable database waits too. The billing route comes from the agent's model: `opencode-go/…` is OpenCode Go. `opencode/…` is OpenCode's own models, where only a recorded free-usage limit is resumed. A model of any other provider run through OpenCode is excluded like an API route.

### Go credentials

The plugin opens OpenCode's database (`$XDG_DATA_HOME/opencode/opencode.db`, else `~/.local/share/opencode/opencode.db`) read-only. It checks the selected `opencode` Console row first and ignores rows whose `metadata.server` is a valid HTTP(S) base URL (without userinfo, query or fragment) targeting another Console server. The retired `console.opencode.ai` host maps to `opencode.ai/console`. Malformed `metadata` or an invalid `metadata.server` blocks fallback like an invalid credential.

A default-Console `opencode` OAuth login or invalid credential waits for verification without falling back. A default-Console `opencode` API key is tried first against `opencode.ai`'s Go usage endpoint and falls back to the `opencode-go` key only on HTTP 401 or 403, never on temporary failures. The fallback comes from the selected `opencode-go` row in the database, or from `auth.json` (`opencode-go` with `type: "api"`) only when the database has no `opencode-go` row at all (a key left in `auth.json` after `opencode auth logout opencode-go` can still be read because OpenCode records no deletions).

The Go usage endpoint's rolling, weekly and monthly windows decide, with a window reported rate-limited or at 100% used up. The confirmed credential and its key, plus the model, are bound to the reservation, so replacing the key or the selected credential cancels it like an account change. When both an `opencode` key and a fallback key exist, identity binding waits until the first confirmed usage check so a 401/403 fallback does not cancel the reservation.

### Free models

The agent's own OpenCode session's latest finished-turn record is read, and only a record whose type states its meaning is acted on: a `provider.free-limit` record that carries the retry delay OpenCode stored with it (written by OpenCode 2.1.2 and later) waits until the recorded failure time plus that delay, without any usage call or account binding, and without a usable delay it uses the [bounded retries](behavior.md#scheduling-a-limit). A free limit older OpenCode recorded as a generic quota failure is excluded like API billing. A recorded balance, budget or credit failure is excluded the same way. A failure recorded without an error waits for verification.

## Trusted gateways

**Trusted gateways** are opt-in for each Claude or Codex provider in the plugin's settings, and empty by default. Trust belongs to one Paseo provider ID and the CLI it ran when the gateway was added: a profile that extends a trusted provider does not inherit it, and an ID later reused for the other CLI starts without any. A saved gateway is an `http:` or `https:` base URL without credentials, query or fragment, normalized to a lowercase scheme and host without a trailing slash. Matching is exact against that URL, so localhost and other local addresses must be added too. The plugin cannot verify the subscription behind a gateway.

### Suggestions and saved addresses

Opening plugin settings starts a background check for each Claude and Codex provider. Both panels share the result. Close and reopen plugin settings to refresh suggestions after a configuration change or retry a failed lookup. The daemon looks for a gateway using that provider ID and CLI. The provider switch stays available during the check. A provider shows a collapsed **Trusted gateways** row only if it has a suggestion or a saved address for its current CLI. A failed lookup leaves saved addresses available. If either CLI is present, **Advanced → Trusted gateways** below Labs lets you choose a provider and manage its addresses even when discovery finds nothing.

For Claude, the plugin reads the provider and daemon environment with the `env` of the user and managed settings files applied over it, and suggests nothing while a cloud switch is active. It does not check whether Claude accepts the rest of a settings file. Codex reads the selected custom model provider's configuration from the home directory using the same restricted environment and 10-second limit as its session configuration check. This settings lookup works before any gateway is trusted. It asks for no account or usage data. Project and session overrides can differ. Only a normalized base URL with the root path, `/v1` or `/backend-api/codex` can be suggested. Matching is exact and case-sensitive after URL normalization and removal of trailing slashes. For any other path the daemon withholds the entire suggestion because paths can contain secrets. Discovery also excludes URL credentials, queries and fragments, even empty `?` or `#` delimiters. The path restriction applies only to suggestions. Existing trust and manually entered custom paths still work. Keep secrets out of manually entered URLs.

The list starts collapsed and counts only saved URLs. **Configured endpoints** shows the suggested address once, even when trusted. **Other gateways** lists the remaining saved addresses. Empty groups are hidden. Only trusted addresses have a shield with a check mark. Hover, focus or tap the shield for its meaning. The ⋯ menu offers Edit and, for trusted addresses, Remove trust. **Add gateway** opens the manual entry field. Manual entry remains available if discovery fails. Only confirming the billing warning for the specific address saves trust. Editing a suggestion prepares a manual entry without changing the provider configuration. Editing a saved URL replaces it in one save after confirmation. Canceling or failing to save leaves the original trust in place. Removing trust deletes the saved address. A configured URL can still appear as a suggestion and needs confirmation again.

### Route and usage

- **Claude gateway:** the route is the `ANTHROPIC_BASE_URL` Claude uses. The plugin always reads the `env` of Claude's settings files too, because it replaces the environment and `auth status` does not show the URL: the user file in the configuration directory, the project's `.claude/settings.json` and `.claude/settings.local.json`, then the managed file. A gateway set only in those files counts like any other: it is API billing until the provider trusts it, even when the plugin missed the session opening. As in Claude Code, a file that is empty or not valid JSON sets nothing. A file that exists but cannot be opened leaves the route unread. An active Bedrock, Vertex or Foundry switch is not a gateway route. A trusted route runs no `auth status` and contacts nothing. It follows the limit notice: a stated reset plus two minutes, or the bounded 15/30/60-minute continue sequence.
- **Codex gateway:** the route is the `base_url` of the model provider Codex's app-server reports as selected. `OPENAI_BASE_URL` still excludes a route first, and so does `openai_base_url` or a `base_url` configured for Codex's built-in `openai` provider, so a gateway set in one of those ways is not supported. A trusted route is accepted whatever login Codex reports, and follows the limit notice like a Claude gateway.
- **codex-lb:** when a trusted Codex base URL ends in `/backend-api/codex` and the value of the model provider's `env_key` is available, the plugin asks `/v1/usage` on the same server with that key. Before starting that request the plugin checks that its session evidence still holds and it has observed no change to the provider’s trust list during the check. A change already reported to the plugin blocks the request even if undone. A change cannot recall a request already sent. Every limit that applies to the model counts on its own, including several with the same window: the key's own limits, and the account pool's. The pool's monthly window is ignored when the pool reports another window, since it covers only accounts on monthly plans. When the check remains valid but the key, response or a recognized limit is missing, the notice decides. No other gateway is asked for usage.

### Changes during planning

The plugin checks each provider’s trust list against the revision observed with that list. If a read disagrees with a trust change observed while it was pending, the plugin reads once more. A second disagreement with a concurrent change counts as unreadable settings. The plugin skips planning a new stop and leaves an existing reservation for another check.

When a check recognizes a gateway but lacks the model, it cannot verify the gateway identity. If trust changes while planning a recognized gateway limit stop, including while waiting to save the reservation, the plugin discards pooled usage even if trust is restored. At the decision to save, it skips the plan if the gateway was not verified or its removal is confirmed.

After such a change, a new reservation for a verified gateway whose removal is unconfirmed keeps the verified binding and any reset time stated in the notice. With no stated reset, the default is a usage check in 15 minutes. Replanning an existing pending reservation preserves a later time chosen by the user and cannot supply a missing gateway binding.

### Session binding

**A gateway reservation is bound to the route read for its stop**, as one-way hashes of the CLI, base URL and model, and for Codex the name of the selected model provider. The route is what the configuration says when the plugin reads it. No CLI reports the URL a running session sends to, so matching readings show that the configuration was the same each time, not where requests went.

- For Claude, the plugin reads the route as the session opens and keeps one-way fingerprints of two base URLs: the one given to that session alone, and the one in effect once the settings files are applied. A stop is bound, and a continue sent, only when the route configured now is the one in effect at the open. A session that brought its own URL is judged by that URL, never by the provider's. A settings file can hide the session's own URL for a while, so once that file no longer names one, the session is judged by its own URL again, including after a restart.
- For Codex, only an interactive parent session whose provider trusts Codex gateways gets an extra configuration read at open. The plugin asks the app-server for `config/read` in the session's working directory. The process has a ten-second timeout. It inherits only path, home, user, temporary directory and system launch settings, including Codex home and SQLite location. A wrapper that requires other variables may fail to report a route. It requests no account, login or usage data in that probe. It compares the selected model provider name and normalized base URL with the configuration at the stop, the usage check and the last route check. Before requesting pooled usage for a reservation, it also checks that the current gateway identity matches the one saved at the stop. A missing or different identity skips that request, even after a new session opens on a trusted gateway. Options set on a single thread and the destination of a running thread are invisible to these checks.
- The open hook returns without waiting for the lookup. A live stop or a delivery waits up to two seconds in total for its session's outstanding route readings. It rechecks that the session still applies before acting. A late answer cannot change another session. A timeout holds that check. It does not create a lasting conflict or prove a gateway for a stop whose opening lookup was still pending.

#### Refresh and conflicting evidence

- A refresh can arrive before Paseo has replaced the runtime. A refresh keeps the original session’s own Claude URL fingerprint and its presence flag, even when a settings file masks the URL. For Codex, the plugin checks an explicit `OPENAI_BASE_URL` even without gateway trust, without launching a process. A change of route or of the same provider’s CLI during a refresh, or a failed refresh including an unreadable Codex trust list, leaves the agent unverified on subsequent Claude or Codex checks regardless of provider ID, even if the next refresh succeeds or the plugin restarts. Paseo refreshes an agent on the provider it already has, so a refresh on another provider than the last opening shows only that a provider switch failed, and is no conflict by itself. If that refresh reads a gateway, the agent is left unverified, because no opening recorded the gateway for its provider. A create, resume or import seen by the plugin starts a fresh comparison. If the plugin missed the new opening, a saved conflict can continue to block a login until another open. When using a login again, reopen the agent to establish it.
- The plugin compares the CLIs it observes at refreshes and stops on the same provider with each other and with the opening CLI when known. A conflicting CLI read while identifying a live overload or checking a live stop counts even when no new reservation is made. A live limit stop can also show that an enabled provider resolves to no supported CLI. This conflicts with a supported CLI observed for the same provider in either order. A disagreement leaves the agent unverified on Claude and Codex checks until a fresh opening or a forget. These observations cannot establish a gateway route. After a restart, a saved reservation can supply the CLI observed at its stop. A refresh alone leaves no record unless it reveals a conflict.
- A configuration changed and changed back between two readings, or changed after the last one, is not seen for either CLI.

#### Missing evidence

- Only a live stop in a session the plugin saw open on the same provider and CLI can establish a gateway reservation's route. If the plugin missed the opening, found the stop during startup, or could not verify the gateway at the stop, the reservation waits for account verification. In these cases the plugin skips pooled usage. If the notice gives no reset time, the next check verifies the account without using the current gateway’s schedule. Neither a later gateway reading nor **Resume now** can supply that missing evidence. An ordinary login can still verify an unbound reservation when no session conflict blocks it.
- Adding trust after a Codex session opened without any trusted gateways requires a fresh opening to establish the route. Older reservations without an opening fingerprint still use the route bound at the stop. Reservations saved before the plugin recorded the CLI and URL fingerprint can only use the checks supported by their saved data.

### Delivery

| At a check | Result |
|---|---|
| The provider no longer trusts the reserved gateway or the current gateway | canceled with `api_route` |
| The provider ID is unchanged but the CLI changed during the check | canceled with `provider_changed` |
| The route is another trusted gateway, or an ordinary login instead of the gateway | canceled with `account_changed` |
| The opening route is unverified, a refresh left the session uncertain, or the reservation was never bound | waits for account verification, unless a row above applies |
| Settings, the Codex configuration or a Claude settings file cannot be read | nothing is sent or canceled unless another check confirms a cancellation above |

If trust becomes uncertain while a route cancellation is pending, the reservation waits for a fresh check. The plugin rechecks the gateway route after reading the agent and settings a second time. It resolves the CLI and its launch options from the same configuration at each check. A confirmed removal of the reserved URL cancels the reservation as `api_route` even if the model provider or URL also changed. When the provider's trust list changes during the final check, including a change that is undone, the plugin stops the send. If the reserved URL is still trusted or the settings are unreadable, the reservation stays pending. It checks trust again after claiming the reservation and reading the prompt. A host change that has not reached the plugin before the send cannot stop it.

A base URL that a launcher script, a `--settings` option or another plugin loaded later adds is not visible to the plugin.
