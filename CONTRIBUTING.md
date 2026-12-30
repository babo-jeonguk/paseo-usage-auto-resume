# Contributing Guide

## Report a problem

- Use the [issue templates](https://github.com/babo-jeonguk/paseo-usage-auto-resume/issues/new/choose) for bugs and feature requests. Report vulnerabilities using the [security policy](SECURITY.md).
- Write in English. Remove credentials, account data, conversation text and local paths from reports, screenshots and fixtures.

## Propose a change

For substantial changes, wait for the issue to be marked `ready-for-agent` or `ready-for-human`. Small fixes may go straight to a pull request.

## Make the change

Use Node 24, Bash, Python 3 with pip and a supported Paseo installation.

```sh
npm ci
npm run setup:hooks
npm run quality
npm run check
paseo plugin install "$PWD"
```

The setup command installs the quality tools in `.cache/quality` and sets this checkout’s Git hooks path to `.githooks`. Commits check staged files and the commit subject. Run `npm run format` to apply Prettier and review the diff before staging.

Paseo compiles the entry points and provides runtime modules. After editing an installed checkout, run `paseo plugin reload usage-auto-resume`. Find plugin messages under `[usage-auto-resume]` in the daemon log.

Use the [architecture](docs/architecture/architecture.md) to locate the responsible module. Follow the [coding standards](CODING_STANDARDS.md) and choose [tests](docs/testing.md#choosing-a-check) for the affected behavior. Update the [reservation rules](docs/behavior.md) when outcomes change.

Keep one topic per document. Link to the authoritative rule and keep both READMEs aligned. Describe module capabilities under **Features** and outgoing interactions under **Relationships**. Update the module table and graph together.

### Adding a provider

Start with `USAGE_SOURCES` in [shared settings](shared/settings.ts). Follow type errors to supply the provider-specific decisions. Type checking cannot establish which notices qualify. Capture real output with credentials and conversation content removed, then test both qualifying and similar unrelated notices. Define the [billing and verification rules](docs/accounts.md) before enabling delivery.

## Open a pull request

Use one logical change per commit with a Conventional Commits subject. Fill in the [pull request template](https://github.com/babo-jeonguk/paseo-usage-auto-resume/blob/main/.github/PULL_REQUEST_TEMPLATE.md), including the checks you ran and any gaps. When contributing from a personal fork, keep **Allow edits from maintainers** enabled.

## Publishing

Maintainers submit a tested commit through the [plugin registry](docs/registry.md).
