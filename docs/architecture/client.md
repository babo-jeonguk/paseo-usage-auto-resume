# Client

## Features

- `index.client.tsx` registers the surfaces in `client/`. The sidebar and composer refresh after a change signal.
- Keep an edit on its owning surface across redraws. Discard it when the reservation is replaced.
- Save provider and prompt settings separately, preserving unrelated fields and the revision of each document.

## Relationships

- **Server**: List and discovery requests, reservation edits, immediate resume requests and change subscriptions.
