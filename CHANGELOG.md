# Changelog

All notable user-facing changes to Usage Auto Resume are documented in this file.

## 1.5.1 - 2026-12-30

### Added

- Added support for the Claude and Codex accounts you add in Paseo 0.23: each conversation is checked and resumed on the account it was opened with, and settings show the email of each CLI login. A Claude OAuth token entered in Paseo follows the limit notice, and an account set to an API key is never resumed (#127)
- Added access for people invited to a shared Paseo 0.23 host: they see the reservations of the conversations they can open, and those who can send messages there can change them and use **Resume now**. Only people who manage the host can open the plugin settings (#128)

### Changed

- Changed the minimum Paseo version from 0.16.0 to 0.18.2 (#110)
- Changed text in the plugin's screens to follow Paseo's interface and content sizes on Paseo 0.21 and later, and controls to move below the text when a row is too narrow for both (#111)
- Changed an automatic resume through a trusted gateway to be tried again after 15 minutes, instead of 30 seconds, when the last account check before sending fails (#127)

### Fixed

- Fixed due reservations not being sent on Paseo 0.23 after the app had loaded the reservation list, until another agent on the host did something (#123 by @levin1006, #125)
- Fixed a limit stop missed while the plugin was off not always being found on Paseo 0.23 after a restart (#125)
- Fixed a pending reservation being canceled when a Claude background task finished after the limit stop and its turn left nothing in the conversation (#124 by @levin1006, #126)
- Fixed a reservation that was skipped while turned off, or given up after its last retry, coming back and continuing after a plugin reload or Paseo restart (#113)
- Fixed the optional **Retry after a provider overload** setting not detecting Antigravity overloads with Antigravity CLI 1.6.4 (#116)
- Fixed **Recent activity** closing when the window became narrower or wider than phone width (#114)
- Fixed screen readers in the web app not being told whether **Recent activity** and the overload explanation are open, which day is chosen when changing a time, and that extra instructions or the continue prompt are being saved (#115)

## 1.5.0 - 2026-12-28

### Added

- Added trusted subscription gateways for Claude and Codex: once you confirm a provider's gateway address in the plugin settings, its agents resume after the gateway's usage limit notice. An address found in the provider's configuration is suggested, and nothing is trusted until you confirm it (#57 by @kushaldotdev, #62 by @sudosz, #81, #82, #83)
- Added usage checks before sending through a trusted codex-lb gateway; when its usage cannot be read, the resume follows the limit notice (#62 by @sudosz)

### Changed

- Changed a Claude gateway set only in Claude's settings files to count as API billing until you trust it, like one set in the environment (#57 by @kushaldotdev, #83)

### Fixed

- Fixed all other reservations being lost when the reservation file could not be read for a moment while one was being changed (#77)
- Fixed a stop missed during a daemon crash getting no reservation when a continue was being sent to that agent at the time (#72)
- Fixed a turn that ended late, or while another prompt was queued, creating, finishing or clearing the reservation of a different turn (#63)
- Fixed a continue being sent, canceled or postponed on an outdated check when the agent's session was closed, reopened or replaced during the check (#64)
- Fixed the **Resume now** question staying open for a new reservation at the same time as the one it was asked for (#69)
- Fixed the time editor closing and losing the typed time when that time was no longer allowed on **Save** (#69)
- Fixed a failed change in the **Auto Resume** list undoing changes to other reservations, and a reservation that had moved being shown as changed (#67, #71)
- Fixed the log quoting part of a damaged reservation or history file, which could include extra instructions (#95)

## 1.4.6 - 2026-12-21

### Changed

- Changed limits identified by a provider error code to leave the reset unknown when the error states conflicting renewal times, instead of picking one of them (#60)
- Changed the plugin to build against the Paseo 0.22 SDK; Paseo `>=0.16.0` hosts are still supported (#60)

### Fixed

- Fixed a pending reservation being canceled when a Claude background command or task finished after the limit stop and Claude only delivered its notification (#56)
- Fixed agents of the `better-paseo-antigravity` plugin provider never getting a reservation after a usage limit; the provider starts on and has its own switch in settings (#59 by @karbono)
- Fixed a reservation being made on Paseo 0.22 when Claude reports a temporary server limit that is not a usage limit (#60)
- Fixed a Codex usage limit being missed when its wording is not recognized but its error code is `usageLimitExceeded` (#60)
- Fixed the reset time being lost when a limit is identified by an error code and only another limit notice of the same turn states the time (#60)

## 1.4.5 - 2026-12-13

### Changed

- Changed the plugin to build against the Paseo 0.21 SDK; Paseo `>=0.16.0` hosts are still supported (#54)

### Fixed

- Fixed a limit stop missed while the plugin was not running being lost when Paseo 0.21 had closed the agent before the plugin started again; the startup scan now also recovers a closed agent from its saved limit error (#54)
- Fixed the **Auto Resume** screen and the conversation's **Auto Resume** button showing an outdated schedule after Paseo 0.21 reconnected to the same host, until the next change or the two-minute refresh (#54)

## 1.4.4 - 2026-12-08

### Fixed

- Fixed the extra instructions **Save** button in a conversation's **Auto Resume** panel being cut off and unreachable on short windows in Paseo 0.20 (#52)

## 1.4.3 - 2026-12-07

### Changed

- Changed the plugin to build against the Paseo 0.19 SDK; Paseo `>=0.16.0` hosts are still supported (#50)

### Fixed

- Fixed a second continue being sent to a conversation after a Paseo 0.19 daemon crash, when the prompt sent before the crash was recorded only in the conversation's timeline (#50)
- Fixed a conversation that switched provider on Paseo 0.19 getting a reservation from a late limit of the provider it left, or carrying over that provider's reservation, retry count or session (#50)

## 1.4.2 - 2026-11-28

### Added

- Added OpenCode Go usage checks with the OpenCode Console API key, falling back to the `opencode-go` key or `auth.json` only when the Console key is rejected (#46)

### Changed

- Changed Antigravity resumes to follow the limit notice and its bounded 15/30/60-minute retries instead of running `agy -p /usage` before sending (#46)
- Changed the plugin to Paseo's current hook and UI APIs, replacing the ones Paseo 0.18 deprecates (#46)

### Fixed

- Fixed Paseo-managed subagents being resumed on their own after a usage limit; their earlier reservations are canceled as `subagent managed by parent` (#45)
