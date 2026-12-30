# Server

## Features

- `index.server.ts` registers permissions, starts recovery and forwards turn events without holding up the host.
- `server/changes.ts` tracks revisions and manages subscriptions. The server releases listeners and the timer on shutdown.

## Relationships

- **Client**: Request results and change revisions for open views.
- **Paseo**: Connection binding and caller access requests.
- **Accounts**: Provider and gateway discovery requests.
- **Resumer**: Session and turn events, settings changes, reservation commands and periodic ticks.
