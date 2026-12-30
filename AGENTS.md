# Usage Auto Resume

- Set up a checkout and submit changes with the [contributing guide](CONTRIBUTING.md).
- Locate a change in the [architecture](docs/architecture/architecture.md). Check [reservation behavior](docs/behavior.md) and [account rules](docs/accounts.md) before changing an outcome. Update the specification and its tests together.
- Review against the request and [coding standards](CODING_STANDARDS.md). Cite the requirement or principle behind each finding.
- Keep the English and Korean READMEs aligned. Check changed claims, local links and anchors, then run `git diff --check`.
- Run `npm run test:focus -- <test files>` while editing. Before handing off code, tests or configuration, run `npm run check` and the [additional checks](docs/testing.md#choosing-a-check) for the change. Report commands, results and anything left unverified.
