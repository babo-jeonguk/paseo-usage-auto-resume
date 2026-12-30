import { randomUUID } from "node:crypto";

export class AppNotReady extends Error {
  name = "AppNotReady";

  constructor(retries) {
    super(`The desktop app did not become ready after ${retries} retries`);
  }
}

// A slow host reaches the app's startup error while its daemon still starts, and a user then clicks Retry. An error is
// a new one when it is not the one last clicked, or when that one was seen gone before it.
export async function awaitDesktopReady(screen, { retries, errors, until }) {
  let clicks = 0;
  let clicked = null;
  for (;;) {
    const seen = await until(async () => {
      const now = await screen.look();
      if (now.ready) return now;
      if (!now.error) clicked = null;
      return now.error && now.error !== clicked ? now : null;
    });
    if (seen.ready) return;
    const last = clicks === retries;
    const now = await screen.look(last ? {} : { click: seen.error });
    errors.push({ clicked: now.clicked === true });
    if (now.ready) return;
    if (now.error !== seen.error) continue;
    if (last) throw new AppNotReady(retries);
    clicks += 1;
    clicked = seen.error;
  }
}

// Runs in the app's window. The look and the click happen in one turn of the page, so nothing changes between them.
function lookAt({ click, fresh }) {
  const { document, XPathResult } = window;
  const shown = (path) => {
    const found = document.evaluate(
      path,
      document,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null,
    );
    for (let i = 0; i < found.snapshotLength; i++)
      if (found.snapshotItem(i).checkVisibility({ visibilityProperty: true }))
        return found.snapshotItem(i);
    return null;
  };
  // An app that was used before opens its last conversation instead of a new workspace.
  if (
    shown('//body//*[text()[normalize-space()="New workspace"]]') ||
    shown('//body//*[@data-testid="message-input-root"]')
  )
    return { ready: true };
  const button = shown('//body//*[@role="button" or self::button][normalize-space()="Retry"]');
  if (!button) return {};
  const names = (window[Symbol.for("startup errors seen")] ??= new WeakMap());
  if (!names.has(button)) names.set(button, fresh);
  const error = names.get(button);
  if (error !== click) return { error };
  button.click();
  return { error, clicked: true };
}

export const desktopScreen = (page) => ({
  look: ({ click } = {}) => page.evaluate(lookAt, { click, fresh: randomUUID() }),
});
