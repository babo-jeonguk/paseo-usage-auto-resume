import { chmod } from 'node:fs/promises';
import assert from 'node:assert/strict';

// Run in the isolated daemon only. The provider starts with a configured URL and no trusted gateways.
export async function gatewaySettings(page, provider, url, shot, settingsDir) {
  const button = name => page.getByRole('button', { name: name + ' for ' + provider, exact: true });
  const actions = address => button('Gateway actions for ' + address);
  const input = page.getByLabel('Trusted gateway base URL for ' + provider, { exact: true });
  const empty = button('Trusted gateways');
  const saved = button('Trusted gateways (1)');
  const trust = button('Trust ' + url);
  const icon = page.getByLabel('Trusted gateway ' + url, { exact: true });
  await empty.waitFor();
  assert.equal(await empty.getAttribute('aria-expanded'), 'false');
  await empty.click();
  await trust.waitFor();
  assert.equal(await input.count(), 0, 'adding an address starts with Add gateway');
  await page.getByText('Configured endpoints', { exact: true }).waitFor();
  assert.equal(await button('Edit ' + url).count(), 0);
  await button('Add gateway').click();
  await input.waitFor();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(await icon.count(), 0);
  await shot('ui-gateway-suggestion');
  await trust.click();
  await page.getByText(/may incur charges/).waitFor();
  await empty.waitFor();
  await shot('ui-gateway-confirm');
  await button('Confirm trust for ' + url).click();
  await saved.waitFor();
  await icon.waitFor();
  await shot('ui-gateway-trusted');
  assert.equal(await button('Remove trust for ' + url).count(), 0);
  const hint = page.getByText('Trusted gateway', { exact: true }).first();
  await icon.focus();
  await hint.waitFor();
  await icon.hover();
  await page.mouse.move(0, 0);
  assert.ok(await icon.evaluate(el => document.activeElement === el));
  assert.ok(await hint.isVisible(), 'pointer exit preserves a focused shield explanation');
  await icon.hover();
  await actions(url).focus();
  assert.ok(await icon.evaluate(el => el.matches(':hover')));
  assert.ok(await hint.isVisible(), 'focus exit preserves a hovered shield explanation');
  await page.mouse.move(0, 0);
  await hint.waitFor({ state: 'hidden' });
  await actions(url).click();
  await button('Remove trust for ' + url).click();
  await empty.waitFor();
  await trust.waitFor();
  assert.equal(await icon.count(), 0);

  // Correct a suggestion without changing the provider's own configuration.
  const manual = 'https://manual.example/v1';
  const changed = 'https://manual.example/v2';
  await actions(url).click();
  await button('Edit ' + url).click();
  assert.equal(await input.inputValue(), url);
  await input.fill(manual + '/');
  await input.press('Enter');
  await button('Confirm trust for ' + manual).waitFor();
  await empty.waitFor();
  await input.fill(changed);
  assert.equal(await button('Confirm trust for ' + manual).count(), 0);
  await input.fill(manual);
  await button('Trust ' + manual).click();
  await button('Confirm trust for ' + manual).click();
  await saved.waitFor();
  await trust.waitFor();
  await page.getByText('Other gateways', { exact: true }).waitFor();
  await shot('ui-gateway-manual');

  await actions(manual).click();
  await button('Edit ' + manual).click();
  await input.fill(changed);
  await button('Trust ' + changed).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await actions(manual).click();
  await button('Edit ' + manual).click();
  await input.fill(changed);
  await button('Trust ' + changed).click();
  const replace = button('Confirm trust for ' + changed);
  if (settingsDir) {
    await chmod(settingsDir, 0o555);
    try {
      await replace.click();
      await page.getByText('Couldn’t save the trusted gateways for ' + provider + '. Try again.', { exact: true }).first().waitFor();
      await saved.waitFor();
      assert.equal(await input.inputValue(), changed);
      await shot('ui-gateway-retry');
    } finally {
      await chmod(settingsDir, 0o755);
    }
  }
  await replace.click();
  await actions(changed).click();
  await saved.waitFor();
  assert.equal(await actions(manual).count(), 0);
  await button('Remove trust for ' + changed).click();
  await empty.waitFor();
  assert.equal(await page.getByText(changed, { exact: true }).count(), 0);
  await empty.click();
}

// An unfinished edit in the web app: focus, Escape, and moving between the provider's row and Advanced.
// The provider has a configured URL and no trusted gateways, and nothing here saves one.
export async function unfinishedGateway(page, provider, url) {
  const button = name => page.getByRole('button', { name, exact: true });
  const row = button('Trusted gateways for ' + provider);
  const advanced = button('Trusted gateways');
  const manage = button('Manage gateways for ' + provider);
  const add = button('Add gateway for ' + provider);
  const input = page.getByLabel('Trusted gateway base URL for ' + provider, { exact: true });
  const draft = 'https://draft.example/v1';
  const confirm = button('Confirm trust for ' + draft + ' for ' + provider);
  const expanded = item => item.getAttribute('aria-expanded');
  /**
   * The field once it has the focus by itself; keys go to the page. The result checks that it is still
   * that element, and focused unless told otherwise: the web field gives up the focus on Enter.
   */
  const focused = async () => {
    await input.waitFor();
    const node = await input.elementHandle();
    await page.waitForFunction(el => document.activeElement === el, node, { timeout: 5000 });
    return async (what, focus = true) => {
      assert.ok(await input.evaluate((el, first) => el === first, node), what);
      if (focus) assert.ok(await input.evaluate(el => document.activeElement === el), what + ' focused');
    };
  };
  await row.click();
  await add.click();
  let same = await focused();
  await page.keyboard.type(draft);
  assert.equal(await input.inputValue(), draft);
  await same('typing keeps the field');
  await page.keyboard.press('Enter');
  await confirm.waitFor();
  await same('asking keeps the field', false);

  await advanced.click();
  await manage.click();
  await input.waitFor({ state: 'detached' });
  assert.equal(await expanded(row), 'false', 'one place at a time');
  await add.click();
  await focused();
  assert.equal(await input.inputValue(), draft, 'the typed address moves along');
  assert.equal(await confirm.count(), 0, 'its confirmation does not');
  await page.keyboard.press('Escape');
  await input.waitFor({ state: 'detached' });
  assert.deepEqual([await expanded(manage), await expanded(advanced)], ['true', 'true'], 'Escape ends only the new entry');

  await button('Gateway actions for ' + url + ' for ' + provider).click();
  await button('Edit ' + url + ' for ' + provider).click();
  same = await focused();
  assert.equal(await input.inputValue(), url);
  await page.keyboard.press('End');
  await page.keyboard.type('/v9');
  assert.equal(await input.inputValue(), url + '/v9');
  await same('typing keeps an edited field');
  await page.keyboard.press('Escape');
  await input.waitFor({ state: 'detached' });
  assert.deepEqual([await expanded(manage), await expanded(advanced)], ['true', 'true'], 'Escape ends only the edit');
  await manage.click();
  await advanced.click();
  assert.equal(await row.count(), 1, 'nothing was saved');
}

// The provider has no detected or saved address. Advanced is the only way to add its first gateway.
export async function manualGateway(page, provider, shot) {
  const button = name => page.getByRole('button', { name, exact: true });
  const advanced = button('Trusted gateways');
  const empty = button('Trusted gateways for ' + provider);
  const saved = button('Trusted gateways (1) for ' + provider);
  const url = 'https://manual.example/tenant/v1';
  await page.getByRole('switch', { name: provider, exact: true }).waitFor();
  assert.equal(await empty.count(), 0, 'a provider without a gateway has no disclosure');
  assert.equal(await advanced.getAttribute('aria-expanded'), 'false');
  await advanced.click();
  await button('Manage gateways for ' + provider).click();
  await shot('ui-gateway-advanced');
  await button('Add gateway for ' + provider).click();
  await page.getByLabel('Trusted gateway base URL for ' + provider, { exact: true }).fill(url);
  await button('Trust ' + url + ' for ' + provider).click();
  assert.equal(await saved.count(), 0);
  await button('Confirm trust for ' + url + ' for ' + provider).click();
  await saved.waitFor();
  await advanced.click();
  await saved.click();
  await page.getByLabel('Trusted gateway ' + url, { exact: true }).waitFor();
  await button('Gateway actions for ' + url + ' for ' + provider).click();
  await button('Remove trust for ' + url + ' for ' + provider).click();
  await saved.waitFor({ state: 'detached' });
  assert.equal(await empty.count(), 0);
}
