# Paseo

## Features

- `server/paseo/` binds host APIs for background work and caller-scoped requests.
- `access.ts` checks permissions and reach. Confirm access outside the write queue and check its validity again at the point of use.

## Relationships

- **Paseo host**: Agent and configuration reads, access checks and prompts for delivery.
