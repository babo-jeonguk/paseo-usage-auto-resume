// Run by e2e.mjs only: in its claude suite, with --ui 1, without --min 1 and without --overload.
import assert from "node:assert/strict";
import { gatewaySettings, manualGateway, unfinishedGateway } from "./gateway-settings.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { chmod, writeFile } from "node:fs/promises";

export async function uiPhase(run) {
  const {
    step,
    note,
    rpc,
    mkAgent,
    hit,
    setUsage,
    jobOf,
    editJob,
    readJobs,
    readHistory,
    newContinues,
    writeSettings,
    waitFor,
    sleep,
    origin,
    out,
    home,
  } = run;
  const S = "claude-ui";
  const isWin = process.platform === "win32";
  const pwRoot =
    process.env.PW_ROOT ??
    (isWin ? null : process.env.HOME + "/.npm/_npx/e41f203b7505f1fb/node_modules/");
  if (!pwRoot)
    throw new Error(
      "--ui 1 on Windows needs PW_ROOT: the node_modules directory that holds playwright",
    );
  const browserAt = process.env.CHROME
    ? { executablePath: process.env.CHROME }
    : isWin
      ? { channel: "msedge" }
      : {
          executablePath:
            process.env.HOME + "/.cache/ms-playwright/chromium-1228/chrome-linux64/chrome",
        };
  const { chromium } = createRequire(pwRoot)("playwright");
  const { expect } = createRequire(pwRoot)("playwright/test");
  const browser = await chromium.launch({ headless: true, ...browserAt });
  const page = await (
    await browser.newContext({ viewport: { width: 1440, height: 960 }, locale: "en-US" })
  ).newPage();
  // Paseo 0.19 and later ask once per app whether to run an external plugin's client code, and show
  // none of the plugin's UI until it is allowed. Playwright answers the dialog whenever it covers a
  // step, as a user installing the plugin would; older hosts never show it.
  await page.addLocatorHandler(
    page.getByText("Allow plugin in this app?", { exact: true }),
    async () => {
      await page.getByRole("button", { name: "Allow", exact: true }).click();
    },
  );
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  const shot = (name) =>
    page.screenshot({ path: join(out, name + ".png"), fullPage: false }).catch(() => {});
  const iso = (ms) => new Date(ms).toISOString();
  const pill = () =>
    page.getByRole("button", { name: "Auto Resume", exact: true }).filter({
      hasText: /^(Resume|Tmr|Mon|Tue|Wed|Thu|Fri|Sat|Sun|Check|Resuming|Unavailable|Waiting)\b/,
    });
  const toast = (t) => page.getByText(t, { exact: true });
  const withUnlabelledFilter = (check) => async () => {
    // With no catalogue labels the picker is unreachable until a filter is active.
    const original = await page.evaluate(() => {
      const raw = localStorage.getItem("sidebar-view");
      const view = raw === null ? { version: 8, state: {} } : JSON.parse(raw);
      view.state.labelFilter = { labels: [""] };
      localStorage.setItem("sidebar-view", JSON.stringify(view));
      return raw;
    });
    try {
      await page.reload();
      return await check();
    } finally {
      await page.evaluate((raw) => {
        if (raw === null) localStorage.removeItem("sidebar-view");
        else localStorage.setItem("sidebar-view", raw);
      }, original);
      await page.reload();
    }
  };
  const expectUnlabelledFilter = async () => {
    await page.getByTestId("sidebar-display-preferences-menu").click({ timeout: 15000 });
    await page.getByTestId("sidebar-display-label-filter").click({ timeout: 15000 });
    await expect(page.getByTestId("sidebar-label-filter-option-unlabelled")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("sidebar-display-preferences-content")).toHaveCount(0);
  };
  const openFromList = async (title, agentId) => {
    const open = page.getByRole("button", { name: `Open ${title}`, exact: true });
    await expectUnlabelledFilter();
    await open.click();
    await expect(open).toBeHidden({ timeout: 45000 });
    const tab = page.getByTestId("workspace-tab-agent_" + agentId);
    await expect(tab).toBeVisible({ timeout: 45000 });
    await expect(tab).toHaveAttribute("aria-selected", "true", { timeout: 45000 });
    await expectUnlabelledFilter();
  };
  const openConversation = async (a) => {
    await page.goto(origin);
    await page
      .getByRole("button", { name: /^UAR E2E/ })
      .first()
      .click({ timeout: 60000 });
    const tab = page.getByTestId("workspace-tab-agent_" + a.id);
    await tab.click({ timeout: 45000 });
  };
  const openPanel = async (a) => {
    await expect(pill()).toBeVisible({ timeout: 60000 });
    await pill().click();
    const panel = page.getByTestId("resume-conversation-" + a.id);
    await expect(panel).toBeVisible({ timeout: 15000 });
    return panel;
  };
  const dump = async (name) => {
    await shot("fail-" + name);
    await writeFile(
      join(out, "fail-" + name + ".txt"),
      page.url() +
        "\n" +
        (await page
          .locator("body")
          .ariaSnapshot()
          .catch(() => "")),
    ).catch(() => {});
  };
  const guarded = (item, name, fn) =>
    step(item, S, name, async () => {
      try {
        return await fn();
      } catch (e) {
        await dump(`${item}-${name.slice(0, 12).replace(/\W+/g, "_")}`);
        throw e;
      }
    });
  // Playwright's own click scrolls even a clipped container, so it would hide a body that cannot scroll.
  const wheelAndClick = async (panel, control) => {
    const top = await panel.boundingBox();
    await page.mouse.move(top.x + top.width / 2, Math.max(top.y, 0) + 24);
    await page.mouse.wheel(0, 1500);
    let at = null;
    await waitFor(
      async () => {
        at = await control.evaluate((el) => {
          const b = el.getBoundingClientRect(),
            x = b.x + b.width / 2,
            y = b.y + b.height / 2;
          const onTop = document.elementFromPoint(x, y);
          return onTop && el.contains(onTop) ? { x, y } : null;
        });
        return !!at;
      },
      "control reachable by scrolling the popover",
      10000,
      200,
    );
    await page.mouse.click(at.x, at.y);
  };
  // Each state is read as its exact value, because an attribute the page lacks would otherwise pass for "off".
  const chooseDay = async (editor, day) => {
    const radio = (name) =>
      editor.getByRole("radiogroup").getByRole("radio", { name, exact: true });
    const other = day === "Today" ? "Tomorrow" : "Today";
    for (const [chosen, left] of [
      [other, day],
      [day, other],
    ]) {
      await radio(chosen).click();
      await expect(radio(chosen)).toHaveAttribute("aria-checked", "true");
      await expect(radio(left)).toHaveAttribute("aria-checked", "false");
    }
  };
  // An "Updates" row with the same name can sit above the installed one, so take the last match.
  let pluginRowSnapshot = "";
  const openSettings = async () => {
    await page.goto(origin);
    await page
      .getByRole("button", { name: "Settings", exact: true })
      .first()
      .click({ timeout: 60000 });
    await page.getByRole("button", { name: "Plugins", exact: true }).first().click();
    const row = page.getByRole("button", { name: "Usage Auto Resume", exact: true }).last();
    pluginRowSnapshot = await row.ariaSnapshot().catch(() => "");
    await row.click({ timeout: 30000 });
    await expect(page.getByRole("heading", { name: "Automatic resume" })).toBeVisible({
      timeout: 30000,
    });
  };
  const hhmm = (ms) => {
    const d = new Date(ms);
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  };
  const openScreen = async () => {
    await page.goto(origin);
    await page
      .getByRole("button", { name: "Auto Resume", exact: true })
      .first()
      .click({ timeout: 60000 });
    await expect(
      page
        .getByRole("button", { name: /^Turn all (off|on)$/ })
        .or(page.getByText("Nothing scheduled", { exact: true })),
    ).toBeVisible({ timeout: 60000 });
  };
  const dayLabel = (ms) => {
    const day = (t) => {
      const d = new Date(t);
      d.setHours(0, 0, 0, 0);
      return d.getTime();
    };
    const days = Math.round((day(ms) - day(Date.now())) / 86400000);
    return days <= 0
      ? "Today"
      : days === 1
        ? "Tomorrow"
        : new Date(ms).toLocaleDateString("en-US", {
            weekday: "short",
            month: "short",
            day: "numeric",
          });
  };
  // Paseo names a settings select after its row and its value.
  const providerChoice = (name) => page.getByRole("button", { name: new RegExp(`^${name}: `) });
  const choose = async (name, choice) => {
    await providerChoice(name).click();
    await page.getByRole("menuitem", { name: choice, exact: true }).click();
  };
  // The agent's title alone also appears in the sidebar, so a text locator would match before a row.
  const screenRow = (title) =>
    page.getByRole("button", { name: new RegExp(`^Change time for ${title}, now `) });
  const headingOf = (title) =>
    page
      .getByRole("button", { name: new RegExp(`^Change time for ${title}, now `) })
      .evaluate((el) => {
        for (let n = el; n; n = n.parentElement) {
          const prev = n.previousElementSibling;
          if (prev && prev.children.length === 0 && prev.textContent) return prev.textContent;
        }
        return null;
      });

  try {
    const u1 = await mkAgent("UI presets");
    let j1 = await hit(u1, "claude");
    await guarded(4, "composer pill: +10m / +30m / +1h and Change time", async () => {
      await openConversation(u1);
      const panel = await openPanel(u1);
      await shot("ui-1-pill");
      let cur = j1.dueAt;
      const seen = [];
      for (const [name, label, ms] of [
        ["Delay 10 minutes", "+10m", 600000],
        ["Delay 30 minutes", "+30m", 1800000],
        ["Delay 1 hour", "+1h", 3600000],
      ]) {
        await panel.getByRole("button", { name, exact: true }).click();
        const want = iso(Date.parse(cur) + ms);
        await waitFor(
          async () => (await jobOf(u1.id)).dueAt === want,
          `${label} applied`,
          20000,
          300,
        );
        cur = want;
        seen.push(`${label}->${want.slice(11, 16)}Z`);
      }
      const target = Date.parse(cur) + 2 * 3600000 + 3 * 60000;
      const crosses = new Date(target).getDate() !== new Date().getDate();
      await panel.getByRole("button", { name: "Change time", exact: true }).click();
      const box = panel.getByRole("textbox", { name: /^New time for / });
      await box.fill(hhmm(target));
      await chooseDay(panel, crosses ? "Tomorrow" : "Today");
      await panel.getByRole("button", { name: "Save time", exact: true }).click();
      await waitFor(
        async () => {
          const d = Date.parse((await jobOf(u1.id)).dueAt);
          return Math.abs(d - target) < 60000;
        },
        "Change time applied",
        20000,
        300,
      );
      await shot("ui-2-after-change");
      return `${seen.join(", ")}, then Change time -> ${(await jobOf(u1.id)).dueAt} (typed ${hhmm(target)}); each moved the reservation's own due time`;
    });

    await guarded(
      4,
      "composer Change time opens clean on a due time with seconds; Cancel and unchanged Save move nothing; the shown earliest saves",
      async () => {
        const due = Math.floor((Date.now() + 40 * 60000) / 60000) * 60000 + 27000;
        const first = Math.ceil(due / 60000) * 60000;
        await editJob(u1.id, { resetAt: iso(due - 120000), dueAt: iso(due), enabled: false });
        await openConversation(u1);
        const panel = await openPanel(u1);
        await expect(panel.getByText(hhmm(due), { exact: true })).toBeVisible({ timeout: 30000 });
        await panel.getByRole("button", { name: "Change time", exact: true }).click();
        const box = panel.getByRole("textbox", { name: /^New time for / });
        const save = panel.getByRole("button", { name: "Save time", exact: true });
        await expect(box).toHaveValue(hhmm(due));
        await expect(panel.getByText(/^Too early/)).toHaveCount(0);
        await expect(save).toBeEnabled();
        await shot("ui-2b-editor-unchanged");
        await panel.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(box).toBeHidden({ timeout: 15000 });
        await panel.getByRole("button", { name: "Change time", exact: true }).click();
        await expect(save).toBeEnabled();
        await save.click();
        await expect(box).toBeHidden({ timeout: 15000 });
        await sleep(2000);
        const kept = await jobOf(u1.id);
        assert.equal(
          kept.dueAt,
          iso(due),
          "Cancel and an unchanged save keep the due time, seconds and all",
        );
        assert.equal(kept.enabled, false, "an unchanged save does not turn the reservation on");
        await expect(toast("Resume time updated")).toHaveCount(0);
        await panel.getByRole("button", { name: "Change time", exact: true }).click();
        await box.fill(hhmm(due - 60000));
        await expect(
          panel.getByText(
            `Too early — the limit resets at ${hhmm(due - 120000)}. Earliest is ${hhmm(first)}.`,
            { exact: true },
          ),
        ).toBeVisible({ timeout: 10000 });
        await expect(save).toBeDisabled();
        await box.fill(hhmm(first));
        await expect(save).toBeEnabled();
        await save.click();
        await waitFor(
          async () => (await jobOf(u1.id)).dueAt === iso(first),
          "earliest whole minute saved",
          20000,
          300,
        );
        assert.equal((await jobOf(u1.id)).enabled, true, "a changed time turns the reservation on");
        return `opened on ${hhmm(due)} (${iso(due)}) with Save on and no error; Cancel and unchanged Save kept it off at that time; ${hhmm(due - 60000)} refused, earliest ${hhmm(first)} saved and turned on`;
      },
    );

    await guarded(
      5,
      "the settings screen tells the page whether the overload explanation is open",
      async () => {
        await openSettings();
        const about = page.getByRole("button", {
          name: "About Retry after a provider overload",
          exact: true,
        });
        const explanation = page.getByText(/If a turn fails because the provider is busy/);
        await page.mouse.move(0, 0);
        await expect(about).toHaveAttribute("aria-expanded", "false");
        await about.hover();
        await expect(explanation).toBeVisible({ timeout: 15000 });
        await expect(about).toHaveAttribute("aria-expanded", "true");
        await shot("ui-3-labs-info");
        await page.mouse.move(0, 0);
        await expect(explanation).toBeHidden();
        await expect(about).toHaveAttribute("aria-expanded", "false");
        return "closed, open while hovered, closed again";
      },
    );

    const u2 = await mkAgent("UI note and prompt");
    await guarded(
      5,
      "extra instructions (composer) + custom continue prompt (settings) are sent together; note deleted",
      async () => {
        const j2 = await hit(u2, "claude");
        const NOTE = "UI-NOTE-" + Math.random().toString(36).slice(2, 7),
          CUSTOM = "UI-CUSTOM-" + Math.random().toString(36).slice(2, 7) + " go on.";
        await openConversation(u2);
        await page.setViewportSize({ width: 1280, height: 360 });
        try {
          const panel = await openPanel(u2);
          await panel.getByRole("button", { name: "Add extra instructions" }).click();
          await panel.getByRole("textbox", { name: /^Extra instructions for / }).fill(NOTE);
          await wheelAndClick(
            panel,
            panel.getByRole("button", { name: "Save extra instructions" }),
          );
          await waitFor(async () => (await jobOf(u2.id))?.note === NOTE, "note saved", 20000, 300);
          await shot("ui-2-note-short-window");
        } finally {
          await page.setViewportSize({ width: 1440, height: 960 });
        }
        await openSettings();
        await shot("ui-3-settings");
        await writeFile(join(out, "ui-3-plugin-row.txt"), pluginRowSnapshot).catch(() => {});
        const prompt = page.getByRole("textbox", { name: "Continue prompt" });
        await prompt.fill(CUSTOM);
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await sleep(2500);
        const fresh = newContinues("claude", CUSTOM);
        await editJob(u2.id, { resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) });
        const req = await fresh.one();
        assert.ok(
          req.last.includes(NOTE) &&
            req.last.includes("Additional instructions from the user for this continue:"),
        );
        const after = await jobOf(u2.id);
        assert.ok(!after || !after.note, "note kept after sending");
        await waitFor(async () => !(await jobOf(u2.id)), "row cleared", 200000, 1000);
        await openSettings();
        await page
          .getByRole("button", { name: "Reset to default" })
          .click()
          .catch(() => {});
        await sleep(1000);
        await writeSettings("resume", 1, { continuePrompt: null });
        return `one continue carries the settings-screen prompt + heading + composer note (${NOTE}); note deleted after sending; settings opened from the installed plugin row in the gallery`;
      },
    );

    const u3 = await mkAgent("UI resume now");
    await guarded(
      6,
      "composer Resume now: toasts for used up / unverified, then one continue",
      async () => {
        const j3 = await hit(u3, "claude");
        await openConversation(u3);
        let panel = await openPanel(u3);
        const resumeNow = async () => {
          await panel.getByRole("button", { name: "Resume now", exact: true }).click();
          await expect(panel.getByText("Send the continue now?", { exact: true })).toBeVisible();
          await panel.getByRole("button", { name: "Send", exact: true }).click();
        };
        const before = await jobOf(u3.id),
          fresh = newContinues("claude");
        await setUsage({ usage: "limited", until: iso(Date.now() + 40 * 60000) });
        await resumeNow();
        await expect(page.getByText(/^Usage is still used up until /)).toBeVisible({
          timeout: 30000,
        });
        await shot("ui-4-used-up");
        assert.deepEqual(await jobOf(u3.id), before);
        await setUsage({ usage: "auth" });
        await resumeNow();
        await expect(toast("Couldn’t verify the account. Check the CLI login.")).toBeVisible({
          timeout: 30000,
        });
        assert.deepEqual(await jobOf(u3.id), before);
        fresh.none();
        await setUsage({});
        await resumeNow();
        await expect(toast("Continue sent")).toBeVisible({ timeout: 30000 });
        await fresh.one();
        await waitFor(async () => !(await jobOf(u3.id)), "row cleared", 200000, 1000);
        assert.equal(
          (await readHistory()).find((e) => e.agentId === u3.id && e.outcome === "continued")
            ?.trigger,
          "manual",
        );
        return 'toasts "Usage is still used up until ..." and "Couldn’t verify the account..." with reservation unchanged and nothing sent; then "Continue sent", exactly 1 continue, history manual';
      },
    );

    const u4 = await mkAgent("UI provider off", "claude-sub");
    await guarded(
      9,
      "Auto Resume names the Claude Sub row by its Paseo name, and keeps the row and open Recent activity at phone width and back",
      async () => {
        await hit(u4, "claude");
        // A due time this far ahead keeps the row under the same day even when midnight passes during the step.
        const due = Date.now() + 4 * 24 * 3600000;
        await editJob(u4.id, { resetAt: iso(due - 120000), dueAt: iso(due) });
        await openScreen();
        const reservation = page.getByTestId("resume-reservation-" + u4.id);
        const row = reservation.getByRole("switch", {
          name: /^Continue UI provider off automatically at /,
        });
        const provider = reservation.getByText("Claude Sub", { exact: true });
        // Only the wide layout has this button, so it shows which layout is on screen.
        const refresh = page.getByRole("button", { name: "Refresh", exact: true });
        // Its reservation is gone, so only open Recent activity shows this button.
        const activity = page.getByRole("button", { name: "Open UI resume now", exact: true });
        await expect(refresh).toBeVisible();
        await expect(row).toBeVisible({ timeout: 30000 });
        await expect(provider).toBeVisible();
        assert.equal(await page.getByText("claude-sub", { exact: true }).count(), 0);
        await expect(activity).toHaveCount(0);
        await page.getByRole("button", { name: /^Recent activity in the last 24 hours/ }).click();
        await expect(activity).toBeVisible();
        const before = await row.elementHandle();
        try {
          try {
            await page.setViewportSize({ width: 390, height: 844 });
            await expect(refresh).toHaveCount(0);
            await expect(row).toBeVisible();
            await expect(activity).toBeVisible();
            await row.evaluate((el, wide) => {
              if (el !== wide)
                throw new Error("Narrowing the list replaced the reservation switch");
              el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
            }, before);
            await expect(row).toBeInViewport({ ratio: 1, timeout: 15000 });
            await expect(provider).toBeVisible();
            await expect(reservation.getByText("claude-sub", { exact: true })).toHaveCount(0);
            await shot("ui-5-provider-label-phone");
          } finally {
            await page.setViewportSize({ width: 1440, height: 960 });
          }
          await expect(refresh).toBeVisible();
          await expect(activity).toBeVisible();
          assert.ok(
            await row.evaluate((el, wide) => el === wide, before),
            "widening kept the same switch",
          );
          await shot("ui-5-provider-label-wide");
        } finally {
          await before.dispose();
        }
        return 'row chip "Claude Sub", no raw ID; switch fully on screen at 390px; the same switch and open Recent activity at 390px and back at 1440px';
      },
    );
    await guarded(
      9,
      "Settings choice turns Claude Sub off: its pending reservation is canceled at once",
      async () => {
        if (!(await jobOf(u4.id))) await hit(u4, "claude");
        await openSettings();
        await expect(page.getByText(/1 pending reservation/)).toBeVisible({ timeout: 30000 });
        await shot("ui-5-settings-pending");
        await choose("Claude Sub", "Off");
        await waitFor(
          async () =>
            (await readHistory()).some((h) => h.agentId === u4.id && h.reason === "provider_off"),
          "provider_off",
          60000,
          500,
        );
        assert.equal(await jobOf(u4.id), undefined);
        await choose("Claude Sub", "Automatic");
        await sleep(1500);
        return "history canceled/provider_off right after choosing Off; back to Automatic; settings opened from the installed plugin row in the gallery";
      },
    );

    const settingsDir = join(home, "plugin-settings", "usage-auto-resume");
    const u22 = await mkAgent("UI save failure", "claude-sub");
    const RAW = /EACCES|\.tmp\b|plugin-settings|requestType|handler_error|Request failed/;
    const readOnlyDirs = !isWin && process.getuid?.() !== 0;
    // The note beside the control, not the toast (the host renders toasts as alerts).
    const inline = (text) =>
      page.locator(
        `xpath=//*[normalize-space(text())="${text}" and not(ancestor-or-self::*[@role="alert"])]`,
      );
    if (!readOnlyDirs)
      note(
        22,
        S,
        "settings save failures",
        "skipped: a read-only directory cannot be simulated on Windows or as root",
      );
    else
      await guarded(
        22,
        "a failed settings save shows a plain message, keeps the choice and the reservation, and a retry clears it",
        async () => {
          await hit(u22, "claude");
          await openSettings();
          await expect(page.getByText(/1 pending reservation/)).toBeVisible({ timeout: 30000 });
          const choice = providerChoice("Claude Sub");
          const shows = (value) => expect(choice).toHaveAccessibleName(`Claude Sub: ${value}`);
          await shows("Automatic");
          await chmod(settingsDir, 0o555);
          try {
            await choose("Claude Sub", "Off");
            const off = "Couldn’t set Claude Sub to Off. Try again.";
            await expect(page.getByRole("alert").filter({ hasText: off })).toBeVisible({
              timeout: 15000,
            });
            await expect(page.getByRole("alert").filter({ hasText: off })).toHaveCount(1);
            await expect(inline(off)).toBeVisible();
            await shows("Automatic");
            assert.doesNotMatch(await page.locator("body").innerText(), RAW);
            await shot("ui-22-save-failed");
            assert.ok(await jobOf(u22.id), "reservation kept after a failed save");
            assert.ok(
              !(await readHistory()).some(
                (h) => h.agentId === u22.id && h.reason === "provider_off",
              ),
              "no provider_off after a failed save",
            );
            await chmod(settingsDir, 0o755);
            await choose("Claude Sub", "Off");
            await expect(toast("Claude Sub set to Off")).toBeVisible({ timeout: 15000 });
            await waitFor(
              async () => (await inline(off).count()) === 0,
              "failure message cleared",
              20000,
              500,
            );
            await waitFor(
              async () =>
                (await readHistory()).some(
                  (h) => h.agentId === u22.id && h.reason === "provider_off",
                ),
              "provider_off",
              60000,
              500,
            );
            await choose("Claude Sub", "Automatic");
            await expect(toast("Claude Sub set to Automatic")).toBeVisible({ timeout: 15000 });
            await writeFile(
              join(settingsDir, "providers.json"),
              JSON.stringify({ version: 2, values: { disabledProviders: [] } }, null, 2),
            );
            await choose("Claude Sub", "Off");
            const conflict = "Settings changed elsewhere. Reload and try again.";
            await expect(inline(conflict)).toBeVisible({ timeout: 15000 });
            await expect(page.getByRole("alert").filter({ hasText: conflict })).toHaveCount(1);
            await shows("Automatic");
            await page.getByRole("button", { name: "Reload", exact: true }).click();
            await waitFor(
              async () => (await inline(conflict).count()) === 0,
              "conflict message cleared",
              20000,
              500,
            );
            await choose("Claude Sub", "Off");
            await expect(toast("Claude Sub set to Off")).toBeVisible({ timeout: 15000 });
            await choose("Claude Sub", "Automatic");
            await expect(toast("Claude Sub set to Automatic")).toBeVisible({ timeout: 15000 });
            const labs = page.getByRole("switch", { name: /Retry after a provider overload/ });
            const labsOn = await labs.isChecked();
            await chmod(settingsDir, 0o555);
            await labs.click();
            const labsMsg = `Couldn’t turn ${labsOn ? "off" : "on"} Retry after a provider overload. Try again.`;
            await expect(inline(labsMsg)).toBeVisible({ timeout: 15000 });
            labsOn ? await expect(labs).toBeChecked() : await expect(labs).not.toBeChecked();
            const DRAFT = "UI-DRAFT-" + Math.random().toString(36).slice(2, 7);
            const prompt = page.getByRole("textbox", { name: "Continue prompt" });
            await prompt.fill(DRAFT);
            await page.getByRole("button", { name: "Save", exact: true }).click();
            await expect(inline("Couldn’t save the continue prompt. Try again.")).toBeVisible({
              timeout: 15000,
            });
            await expect(prompt).toHaveValue(DRAFT);
            assert.doesNotMatch(await page.locator("body").innerText(), RAW);
            await chmod(settingsDir, 0o755);
            await page
              .getByRole("button", { name: "Reset to default" })
              .click()
              .catch(() => {});
            await sleep(1000);
            await writeSettings("resume", 1, { continuePrompt: null });
          } finally {
            await chmod(settingsDir, 0o755).catch(() => {});
          }
          return "friendly toast + inline message, choice and reservation unchanged, no raw path; retry turned it off; conflict offered Reload; Labs and continue prompt kept their values";
        },
      );

    const u24 = await mkAgent("UI manual", "claude-sub"),
      u24off = await mkAgent("UI manual switched off", "claude-sub");
    await guarded(
      24,
      "Manual chosen in settings: the reservation still waits after its time, and Resume now sends one continue",
      async () => {
        await openSettings();
        await choose("Claude Sub", "Manual");
        await expect(toast("Claude Sub set to Manual")).toBeVisible({ timeout: 15000 });
        try {
          await hit(u24, "claude");
          const other = await hit(u24off, "claude");
          const switchTo = (enabled) =>
            rpc("auto-resume.set-enabled", {
              agentId: u24off.id,
              id: other.id,
              dueAt: other.dueAt,
              enabled,
            });
          await switchTo(true);
          await switchTo(false);
          const fresh = newContinues("claude"),
            past = { resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) };
          await editJob(u24.id, past);
          await editJob(u24off.id, past);
          // The skip of the reservation that was switched off shows that a tick has passed over the waiting one.
          await waitFor(
            async () =>
              (await readHistory()).some((h) => h.agentId === u24off.id && h.outcome === "skipped"),
            "a tick after the due time",
            240000,
            1000,
          );
          fresh.none();
          await openScreen();
          const row = page.getByTestId("resume-reservation-" + u24.id);
          await expect(row.getByText("Waiting for you", { exact: true }).first()).toBeVisible();
          await expect(row.getByRole("switch")).toHaveCount(0);
          await shot("ui-24-waiting");
          await openConversation(u24);
          await expect(pill()).toHaveText("Waiting for you", { timeout: 60000 });
          const panel = await openPanel(u24);
          await panel.getByRole("button", { name: "Resume now", exact: true }).click();
          await panel.getByRole("button", { name: "Send", exact: true }).click();
          await expect(toast("Continue sent")).toBeVisible({ timeout: 30000 });
          await fresh.one();
          await waitFor(async () => !(await jobOf(u24.id)), "row cleared", 200000, 1000);
          return "Waiting for you on the screen and the pill after the due time, nothing sent; Resume now sent exactly 1 continue";
        } finally {
          await openSettings();
          await choose("Claude Sub", "Automatic");
        }
      },
    );

    const T1 = "UI screen row",
      T2 = "UI screen later day";
    const r1 = await mkAgent(T1),
      r2 = await mkAgent(T2);
    await hit(r1, "claude");
    await hit(r2, "claude");
    const later = new Date();
    later.setDate(later.getDate() + 2);
    later.setHours(10, 0, 0, 0);
    await editJob(r2.id, { resetAt: iso(later.getTime() - 120000), dueAt: iso(later.getTime()) });
    await guarded(15, "screen groups reservations under their day", async () => {
      await openScreen();
      const want1 = dayLabel(Date.parse((await jobOf(r1.id)).dueAt)),
        want2 = dayLabel(later.getTime());
      assert.notEqual(want1, want2);
      await waitFor(
        async () => (await headingOf(T2).catch(() => null)) === want2,
        `${T2} under ${want2}`,
        30000,
        500,
      );
      assert.equal(await headingOf(T1), want1);
      await shot("ui-7-screen");
      return `"${T1}" under ${want1}, "${T2}" under ${want2}`;
    });

    await guarded(
      15,
      "header names an earlier verification check before the next continue, matching row order",
      async () => {
        const saved = await jobOf(r2.id);
        const conts = (await readJobs())
          .filter((j) => j.agentId !== r2.id && j.state === "pending" && j.enabled && !j.waiting)
          .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
        assert.ok(conts[0], "no enabled pending continue to seed the check before");
        const checkAt = Date.parse(conts[0].dueAt) - 5 * 60000;
        assert.ok(
          checkAt > Date.now() + 2 * 60000,
          `earliest continue ${conts[0].dueAt} is too close to now for a check 5 minutes before it to stay in the future`,
        );
        await editJob(r2.id, { waiting: "usage", resetAt: null, dueAt: iso(checkAt) });
        try {
          await openScreen();
          const on = (await readJobs())
            .filter((j) => j.state === "pending" && j.enabled)
            .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
          const firstCheck = on.find((j) => j.waiting),
            firstContinue = on.find((j) => !j.waiting);
          assert.ok(
            firstCheck &&
              firstContinue &&
              Date.parse(firstCheck.dueAt) < Date.parse(firstContinue.dueAt),
            "seeded check should be the earlier event",
          );
          const want = `Next check ${hhmm(Date.parse(firstCheck.dueAt))} · Next at ${hhmm(Date.parse(firstContinue.dueAt))}`;
          await expect(page.getByText(want, { exact: true })).toBeVisible({ timeout: 30000 });
          const top = async (title) =>
            (
              await page
                .getByRole("button", { name: new RegExp(`^Change time for ${title}, now `) })
                .boundingBox()
            )?.y ?? NaN;
          const [y2, y1] = [await top(T2), await top(T1)];
          assert.ok(
            y2 < y1,
            `check row "${T2}" (y=${y2}) should be above continue row "${T1}" (y=${y1})`,
          );
          await shot("ui-7b-screen-next-check");
          return `header "${want}"; "${T2}" check row above "${T1}" continue row`;
        } finally {
          await editJob(r2.id, { waiting: undefined, resetAt: saved.resetAt, dueAt: saved.dueAt });
          await waitFor(
            async () =>
              (await jobOf(r2.id))?.dueAt === saved.dueAt && !(await jobOf(r2.id))?.waiting,
            `${T2} restored`,
            20000,
            300,
          );
        }
      },
    );

    await guarded(15, "screen row shows a weekly wait in days and speaks it in words", async () => {
      const weekly = Date.now() + (167 * 60 + 30) * 60000;
      await editJob(r2.id, { resetAt: iso(weekly - 120000), dueAt: iso(weekly) });
      await openScreen();
      const change = page.getByRole("button", {
        name: `Change time for ${T2}, now ${hhmm(weekly)}`,
        exact: true,
      });
      await expect(change).toBeVisible({ timeout: 30000 });
      const shown = await change.evaluate((el) => {
        const status = el.nextElementSibling;
        return (status?.querySelector('[aria-hidden="true"]') ?? status)?.textContent ?? null;
      });
      assert.equal(shown, "in 7d");
      const tree = await change.locator("xpath=..").ariaSnapshot();
      assert.match(tree, /^- text: in 7 days$/m, tree);
      assert.doesNotMatch(tree, /\b\d+[dhm]\b/, tree);
      await shot("ui-7c-screen-weekly");
      return `"${T2}" shows "${shown}"; accessibility tree: ${tree.replace(/\n/g, " | ")}`;
    });

    const NOTE = "UI-ROW-NOTE-" + Math.random().toString(36).slice(2, 7);
    await guarded(
      15,
      "screen row: +10m, Change time and extra instructions change only that reservation",
      async () => {
        await openScreen();
        const other = await jobOf(r2.id);
        const cur = (await jobOf(r1.id)).dueAt;
        await page.getByRole("button", { name: `Delay 10 minutes for ${T1}`, exact: true }).click();
        const bumped = iso(Date.parse(cur) + 600000);
        await waitFor(
          async () => (await jobOf(r1.id)).dueAt === bumped,
          "+10m applied",
          20000,
          300,
        );
        const target = Date.parse(bumped) + 2 * 3600000 + 3 * 60000;
        const crosses = new Date(target).getDate() !== new Date().getDate();
        await page
          .getByRole("button", { name: new RegExp(`^Change time for ${T1}, now `) })
          .click();
        await page
          .getByRole("textbox", { name: `New time for ${T1}`, exact: true })
          .fill(hhmm(target));
        await chooseDay(page, crosses ? "Tomorrow" : "Today");
        await page.getByRole("button", { name: "Save time", exact: true }).click();
        await waitFor(
          async () => Math.abs(Date.parse((await jobOf(r1.id)).dueAt) - target) < 60000,
          "Change time applied",
          20000,
          300,
        );
        await page
          .getByRole("button", { name: `Add extra instructions for ${T1}`, exact: true })
          .click();
        await page
          .getByRole("textbox", { name: `Extra instructions for ${T1}`, exact: true })
          .fill(NOTE);
        await page.getByRole("button", { name: "Save extra instructions", exact: true }).click();
        await waitFor(async () => (await jobOf(r1.id))?.note === NOTE, "note saved", 20000, 300);
        await expect(page.getByText(`Extra Instructions : ${NOTE}`, { exact: true })).toBeVisible({
          timeout: 15000,
        });
        await shot("ui-8-screen-row");
        assert.deepEqual(await jobOf(r2.id), other, "the other reservation changed");
        return `+10m -> ${bumped.slice(11, 16)}Z, Change time -> ${(await jobOf(r1.id)).dueAt} (typed ${hhmm(target)}), note ${NOTE} shown on the row; "${T2}" unchanged`;
      },
    );

    await guarded(
      15,
      "screen row Change time opens clean on a due time with seconds; Cancel and unchanged Save move nothing",
      async () => {
        const saved = await jobOf(r1.id);
        const due = Math.floor((Date.now() + 50 * 60000) / 60000) * 60000 + 27000;
        await editJob(r1.id, { resetAt: iso(due - 120000), dueAt: iso(due), enabled: false });
        try {
          await openScreen();
          const open = page.getByRole("button", {
            name: `Change time for ${T1}, now ${hhmm(due)}`,
            exact: true,
          });
          await open.click({ timeout: 30000 });
          const box = page.getByRole("textbox", { name: `New time for ${T1}`, exact: true });
          const save = page.getByRole("button", { name: "Save time", exact: true });
          await expect(box).toHaveValue(hhmm(due));
          await expect(page.getByText(/^Too early/)).toHaveCount(0);
          await expect(save).toBeEnabled();
          await shot("ui-8b-screen-editor-unchanged");
          await page.getByRole("button", { name: "Cancel", exact: true }).click();
          await expect(box).toBeHidden({ timeout: 15000 });
          await open.click();
          await expect(save).toBeEnabled();
          await save.click();
          await expect(box).toBeHidden({ timeout: 15000 });
          await sleep(2000);
          const kept = await jobOf(r1.id);
          assert.equal(
            kept.dueAt,
            iso(due),
            "Cancel and an unchanged save keep the due time, seconds and all",
          );
          assert.equal(kept.enabled, false, "an unchanged save does not turn the reservation on");
          return `row opened on ${hhmm(due)} (${iso(due)}) with Save on and no error; Cancel and unchanged Save kept it off at that time`;
        } finally {
          await editJob(r1.id, {
            resetAt: saved.resetAt,
            dueAt: saved.dueAt,
            enabled: saved.enabled,
          });
          await waitFor(
            async () => (await jobOf(r1.id))?.dueAt === saved.dueAt,
            `${T1} restored`,
            20000,
            300,
          );
        }
      },
    );

    await guarded(
      15,
      "screen row Open goes to its conversation and keeps the sidebar label filter",
      withUnlabelledFilter(async () => {
        await openScreen();
        await openFromList(T2, r2.id);
        await expect(pill()).toBeVisible({ timeout: 45000 });
        return `conversation of "${T2}" opened with its Auto Resume pill`;
      }),
    );

    await guarded(
      15,
      "Turn all off / Turn all on change every pending reservation on screen",
      async () => {
        await openScreen();
        const pending = async () => (await readJobs()).filter((j) => j.state === "pending");
        const shown = (await pending()).length;
        await page.getByRole("button", { name: "Turn all off", exact: true }).click();
        await expect(
          toast(`${shown} ${shown === 1 ? "schedule" : "schedules"} turned off`),
        ).toBeVisible({ timeout: 30000 });
        await waitFor(
          async () => (await pending()).every((j) => !j.enabled),
          "all off",
          20000,
          300,
        );
        await expect(page.getByText("All turned off", { exact: true })).toBeVisible();
        await shot("ui-9-all-off");
        await page.getByRole("button", { name: "Turn all on", exact: true }).click();
        await expect(
          toast(`${shown} ${shown === 1 ? "schedule" : "schedules"} turned on`),
        ).toBeVisible({ timeout: 30000 });
        await waitFor(async () => (await pending()).every((j) => j.enabled), "all on", 20000, 300);
        return `${shown} pending reservations turned off, "All turned off" shown, then all turned on again`;
      },
    );

    await guarded(
      15,
      "screen row switch off: skipped at its due time, extra instructions dropped, nothing sent",
      async () => {
        await openScreen();
        const toggle = page.getByRole("switch", {
          name: new RegExp(`^Continue ${T1} automatically at `),
        });
        await expect(toggle).toHaveAttribute("aria-checked", "true");
        await toggle.click();
        await waitFor(
          async () => (await jobOf(r1.id))?.enabled === false,
          "switched off",
          20000,
          300,
        );
        await expect(toggle).toHaveAttribute("aria-checked", "false");
        // The header detail; Recent activity's summary also ends in "· 1 skipped".
        await expect(
          page.getByText(
            /^(Next (check )?at \d\d:\d\d|Next check \d\d:\d\d · Next at \d\d:\d\d|Next at \d\d:\d\d · Next check \d\d:\d\d|Next check and resume at \d\d:\d\d) · 1 skipped$/,
          ),
        ).toBeVisible({ timeout: 15000 });
        const fresh = newContinues("claude");
        await editJob(r1.id, { resetAt: iso(Date.now() - 120000), dueAt: iso(Date.now() - 60000) });
        await waitFor(
          async () =>
            (await readHistory()).some((h) => h.agentId === r1.id && h.outcome === "skipped"),
          "skipped",
          240000,
          1000,
        );
        fresh.none();
        assert.equal(await jobOf(r1.id), undefined);
        assert.ok(!(await readJobs()).some((j) => j.note === NOTE), "note kept after the skip");
        return 'switch off -> "1 skipped" in the header; at the due time history skipped, row and its note gone, 0 continues';
      },
    );

    const u5 = await mkAgent("UI live screen"),
      u6 = await mkAgent("UI live pill");
    await guarded(
      21,
      "a reservation from a hook appears on the Auto Resume screen within 5 s without reloading",
      async () => {
        await openScreen();
        const row = screenRow("UI live screen");
        await expect(row).toHaveCount(0);
        const job = await hit(u5, "claude");
        const created = Date.now();
        await expect(row).toBeVisible({ timeout: 5000 });
        const ms = Date.now() - created;
        await shot("ui-10-live-screen");
        return `${job.dueAt} appeared ${ms} ms after the reservation was stored, with the screen already open (no reload)`;
      },
    );
    await guarded(
      21,
      "a reservation from a hook appears as a composer pill within 5 s without reloading",
      async () => {
        await openConversation(u6);
        await expect(pill()).toHaveCount(0);
        const job = await hit(u6, "claude");
        const created = Date.now();
        await expect(pill()).toBeVisible({ timeout: 5000 });
        const ms = Date.now() - created;
        await shot("ui-11-live-pill");
        return `${job.dueAt} pill appeared ${ms} ms after the reservation was stored, with the conversation already open (no reload)`;
      },
    );

    await guarded(
      12,
      "Recent activity (UI) shows continued, resume-now, skipped, canceled outcomes and opens the skipped conversation without clearing the sidebar label filter",
      withUnlabelledFilter(async () => {
        await page.goto(origin);
        await page
          .getByRole("button", { name: "Auto Resume", exact: true })
          .first()
          .click({ timeout: 60000 });
        const header = page.getByRole("button", { name: /^Recent activity in the last 24 hours/ });
        await expect(header).toBeVisible({ timeout: 60000 });
        const summary = await header.innerText();
        await expect(page.getByRole("button", { name: `Open ${T1}`, exact: true })).toHaveCount(0);
        await expect(header).toHaveAttribute("aria-expanded", "false");
        await header.click();
        await expect(page.getByText("Claude Sub", { exact: true }).first()).toBeVisible({
          timeout: 15000,
        });
        await expect(header).toHaveAttribute("aria-expanded", "true");
        const seen = [];
        for (const text of [
          "Continued · Resume now",
          "Continued",
          "Skipped · turned off",
          "Canceled · provider turned off",
          "Canceled · a newer message",
        ]) {
          const found = await page
            .getByText(text, { exact: true })
            .first()
            .isVisible()
            .catch(() => false);
          seen.push(`${text}:${found ? "y" : "n"}`);
        }
        await shot("ui-6-recent-activity");
        assert.ok(seen.filter((s) => s.endsWith(":y")).length >= 4, seen.join(" "));
        await openFromList(T1, r1.id);
        return `header "${summary.replace(/\s+/g, " ")}"; rows ${seen.join(", ")}; chip "Claude Sub"`;
      }),
    );

    await guarded(
      23,
      "gateway suggestions require confirmation and removing trust restores the suggestion",
      async () => {
        await openSettings();
        await gatewaySettings(
          page,
          "Claude Sub",
          run.modelUrl,
          shot,
          readOnlyDirs ? settingsDir : null,
        );
        await unfinishedGateway(page, "Claude Sub", run.modelUrl);
        await manualGateway(page, "Claude Manual", shot);
        return "Claude Sub gateway trust removed";
      },
    );
  } finally {
    if (pageErrors.length) note(0, S, "browser page errors", pageErrors.slice(0, 5).join(" | "));
    await browser.close().catch(() => {});
  }
}
