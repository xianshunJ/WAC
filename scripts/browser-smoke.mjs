import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.WAC_PLAYWRIGHT_PATH || 'playwright');
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url)).replace(/\/$/, '');
const artifactDir = process.env.WAC_ARTIFACTS_DIR || join(root, 'artifacts');
await mkdir(artifactDir, { recursive: true });
const executablePath = process.env.WAC_CHROME_PATH || undefined;
const browser = await chromium.launch({
  executablePath,
  channel: executablePath ? undefined : 'chromium',
  headless: true,
});
const errors = [];
async function finishOnboarding(page) {
  await page.waitForSelector('#profile-dialog[open]');
  await page.locator('#profile-form [name=fieldOfStudy]').fill('History');
  await page.locator('#profile-form [name=preferredBlockMinutes]').fill('60');
  await page.getByRole('button', { name: 'Save my preferences', exact: true }).click();
  await page.waitForSelector('#profile-dialog[open]', { state: 'hidden' });
}
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
async function exercisePlanDrag(page) {
  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.getByRole('button', { name: 'Patterns', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[data-mode=patterns]').getAttribute('aria-pressed') === 'true',
  );
  await page.getByRole('tab', { name: /Work blocks/ }).click();
  await page.waitForSelector('#plan-list [data-drag-block]');
  const hint = (await page.locator('.calendar-pane [data-calendar-hint]').innerText()).trim();
  assert.equal(hint.includes('\n'), false);
  assert.match(hint, /drag/i);
  assert.match(hint, /list/i);
  assert.match(hint, /arrow keys/i);
  let target = null;
  for (let week = 0; week < 4 && !target; week += 1) {
    if (week) await page.locator('.calendar-pane [data-week-nav="next"]').click();
    await page.evaluate(() => {
      const toast = document.querySelector('#toast');
      if (toast) toast.hidden = true;
      const body = document.querySelector('.calendar-pane .week-body');
      if (body) body.scrollTop = 0;
      document.querySelector('.calendar-pane .week-calendar')?.scrollIntoView({ block: 'center' });
    });
    target = await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('wac-preview-v1'));
      const gap = state.settings.breakMinutes * 60000;
      const tags = { low: '+', medium: '++', high: '+++' };
      const words = { low: 'Low', medium: 'Medium', high: 'High' };
      const at = (day, minutes) => {
        const [year, month, date] = day.split('-').map(Number);
        const value = new Date(year, month - 1, date, 0, 0, 0, 0);
        value.setMinutes(minutes);
        return value.getTime();
      };
      const dayKey = (ms) => {
        const date = new Date(ms);
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      };
      const overlaps = (a0, a1, b0, b1) => a0 < b1 + gap && a1 + gap > b0;
      const busy = [...document.querySelectorAll('.calendar-pane .calendar-event:not(.work)')].map(
        (event) => {
          const top = parseFloat(event.style.top);
          const height = parseFloat(event.style.height);
          return {
            day: event.closest('.day-lane').dataset.day,
            startMin: Math.round(8 * 60 + (top / 52) * 60),
            endMin: Math.round(8 * 60 + ((top + height) / 52) * 60),
          };
        },
      );
      const clock = (ms) =>
        new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
      const blocks = [...state.blocks].sort((a, b) => new Date(a.start) - new Date(b.start));
      for (const block of blocks) {
        if (block.googleEventId) continue;
        const task = state.tasks.find((item) => item.id === block.taskId);
        if (!task) continue;
        const durationMin = Math.round((new Date(block.end) - new Date(block.start)) / 60000);
        const deadline = new Date(task.due).getTime();
        const others = state.blocks.filter((item) => item.id !== block.id);
        const plannedOthers = others
          .filter((item) => item.taskId === task.id)
          .reduce(
            (sum, item) => sum + Math.round((new Date(item.end) - new Date(item.start)) / 60000),
            0,
          );
        if (durationMin > task.estimateMinutes - plannedOthers) continue;
        const taken = (startMs, endMs) =>
          others.some((item) =>
            overlaps(startMs, endMs, new Date(item.start).getTime(), new Date(item.end).getTime()),
          ) ||
          busy.some((item) =>
            overlaps(startMs, endMs, at(item.day, item.startMin), at(item.day, item.endMin)),
          );
        for (const lane of document.querySelectorAll('.calendar-pane .day-lane')) {
          const day = lane.dataset.day;
          if (!state.settings.weekends) {
            const weekday = new Date(at(day, 0)).getDay();
            if (weekday === 0 || weekday === 6) continue;
          }
          const used = others
            .filter((item) => dayKey(new Date(item.start).getTime()) === day)
            .reduce(
              (sum, item) => sum + Math.round((new Date(item.end) - new Date(item.start)) / 60000),
              0,
            );
          if (used + durationMin > state.settings.dailyLimit) continue;
          for (let minutes = 9 * 60; minutes + durationMin <= 19 * 60; minutes += 15) {
            if (minutes + 15 + durationMin > 19 * 60) continue;
            const startMs = at(day, minutes);
            const endMs = startMs + durationMin * 60000;
            const laterMs = startMs + 15 * 60000;
            const laterEnd = laterMs + durationMin * 60000;
            if (startMs < Date.now() + 60000 || endMs > deadline || laterEnd > deadline) continue;
            if (startMs === new Date(block.start).getTime()) continue;
            if (taken(startMs, endMs) || taken(laterMs, laterEnd)) continue;
            const rect = lane.getBoundingClientRect();
            const offsetY = ((minutes - 480) / 60) * 52;
            const y = rect.top + offsetY;
            const x = rect.left + rect.width / 2;
            const snapped = Math.round((8 * 60 + (offsetY / 52) * 60) / 15) * 15;
            if (snapped !== minutes) continue;
            const body = lane.closest('.week-body').getBoundingClientRect();
            const visible =
              y >= Math.max(body.top, 0) + 2 &&
              y <= Math.min(body.bottom, window.innerHeight) - 2 &&
              x >= rect.left + 2 &&
              x <= rect.right - 2 &&
              x >= 0 &&
              x <= window.innerWidth;
            if (!visible || document.elementFromPoint(x, y)?.closest('.day-lane') !== lane)
              continue;
            return {
              blockId: block.id,
              day,
              offsetY,
              start: new Date(startMs).toISOString(),
              label: clock(startMs),
              currentLabel: clock(new Date(block.start).getTime()),
              title: task.title,
              effort: task.effort,
              effortText: `${tags[task.effort] || '+'} ${words[task.effort] || 'Low'}`,
            };
          }
        }
      }
      return null;
    });
  }
  if (!target) {
    const debug = await page.evaluate(() => {
      const state = JSON.parse(localStorage.getItem('wac-preview-v1'));
      return {
        now: new Date().toISOString(),
        lanes: [...document.querySelectorAll('.calendar-pane .day-lane')].map(
          (lane) => lane.dataset.day,
        ),
        blocks: state.blocks.map((block) => ({
          id: block.id,
          start: block.start,
          end: block.end,
          taskId: block.taskId,
        })),
      };
    });
    throw new Error(`No free visible week slot. ${JSON.stringify(debug)}`);
  }
  const handle = page.locator(`#plan-list [data-drag-block="${target.blockId}"]`);
  const dragLabel = await handle.getAttribute('aria-label');
  assert.match(dragLabel, /Drag to week/);
  assert.match(dragLabel, new RegExp(escapeRegex(target.title)));
  assert.match(dragLabel, new RegExp(escapeRegex(target.currentLabel)));
  assert.equal(
    await handle.getAttribute('aria-keyshortcuts'),
    'ArrowUp ArrowDown ArrowLeft ArrowRight',
  );
  const row = handle.locator('xpath=ancestor::article[1]');
  assert.match(await row.innerText(), new RegExp(escapeRegex(target.effortText)));
  assert.equal(await row.getByRole('button', { name: 'Earlier', exact: true }).count(), 1);
  assert.ok((await handle.evaluate((el) => el.getBoundingClientRect().height)) >= 32);
  let point = null;
  for (let attempt = 0; attempt < 6 && !point; attempt += 1) {
    point = await page.evaluate(({ blockId, day, offsetY }) => {
      const lane = document.querySelector(`.calendar-pane .day-lane[data-day="${day}"]`);
      const button = document.querySelector(
        `#plan-list [data-drag-block="${CSS.escape(blockId)}"]`,
      );
      if (!lane || !button) return { ok: false };
      const laneRect = lane.getBoundingClientRect();
      const buttonRect = button.getBoundingClientRect();
      const body = lane.closest('.week-body').getBoundingClientRect();
      const x = laneRect.left + laneRect.width / 2;
      const y = laneRect.top + offsetY;
      const bx = buttonRect.x + buttonRect.width / 2;
      const by = buttonRect.y + buttonRect.height / 2;
      const pointOk =
        y >= Math.max(body.top, 0) + 2 &&
        y <= Math.min(body.bottom, window.innerHeight) - 2 &&
        x >= 0 &&
        x <= window.innerWidth &&
        document.elementFromPoint(x, y)?.closest('.day-lane') === lane;
      const buttonHit = document.elementFromPoint(bx, by);
      const buttonOk =
        by >= 1 &&
        by <= window.innerHeight - 1 &&
        bx >= 0 &&
        bx <= window.innerWidth &&
        (buttonHit === button || button.contains(buttonHit));
      if (pointOk && buttonOk) return { ok: true, x, y, bx, by };
      const delta = !pointOk ? y - window.innerHeight / 2 : by - window.innerHeight / 2;
      window.scrollBy(0, delta);
      return { ok: false };
    }, target);
    if (!point?.ok) point = null;
  }
  if (!point) throw new Error(`Could not show ${target.title} and ${target.day} together.`);
  await page.mouse.move(point.bx, point.by);
  await page.mouse.down();
  await page.mouse.move(point.x, point.y, { steps: 25 });
  let labelText = '';
  let outline = '';
  try {
    const label = page.locator('.calendar-pane .day-lane.drop-target .drop-time');
    await label.waitFor({ state: 'visible', timeout: 3000 });
    labelText = (await label.innerText()).trim();
    outline = await page.locator('.calendar-pane .day-lane.drop-target').evaluate((el) => {
      const style = getComputedStyle(el);
      return `${style.outlineStyle} ${style.outlineWidth}`;
    });
  } finally {
    await page.mouse.up();
  }
  assert.equal(labelText, target.label);
  assert.match(outline, /solid/);
  try {
    await page.waitForFunction(
      ({ id, start }) => {
        const state = JSON.parse(localStorage.getItem('wac-preview-v1'));
        const block = state.blocks.find((item) => item.id === id);
        if (block?.start !== start) return false;
        const button = document.querySelector(
          `.calendar-pane [data-drag-block="${CSS.escape(id)}"]`,
        );
        const when = new Date(start).toLocaleTimeString('en-US', {
          hour: 'numeric',
          minute: '2-digit',
        });
        return Boolean(button && (button.getAttribute('aria-label') || '').includes(when));
      },
      { id: target.blockId, start: target.start },
      { timeout: 8000 },
    );
  } catch (error) {
    const toast = await page.locator('#toast').textContent();
    throw new Error(`Drag did not save ${target.start}. Toast: ${toast}. ${error.message}`);
  }
  const weekBlock = page.locator(`.calendar-pane [data-drag-block="${target.blockId}"]`);
  const accessible = await weekBlock.getAttribute('aria-label');
  assert.match(accessible, new RegExp(escapeRegex(target.effortText)));
  assert.match(accessible, /\d{1,2}:\d{2}/);
  assert.equal(
    (await page
      .locator('.calendar-pane')
      .getByRole('button', { name: new RegExp(escapeRegex(target.effortText)) })
      .count()) > 0,
    true,
  );
  const text = await weekBlock.evaluate((el) => el.textContent);
  assert.match(text, new RegExp(escapeRegex(target.effortText)));
  assert.match(text, /\d{1,2}:\d{2}/);
  const image = await weekBlock.evaluate((el) => getComputedStyle(el).backgroundImage);
  assert.match(image, /repeating-linear-gradient/);
  assert.match(image, /135deg/);
  const minHeight = await weekBlock.evaluate((el) => getComputedStyle(el).minHeight);
  assert.equal(minHeight, '24px');
  await page.waitForTimeout(250);
  await weekBlock.focus();
  await page.keyboard.press('ArrowDown');
  const later = await page.evaluate((start) => {
    const date = new Date(start);
    date.setMinutes(date.getMinutes() + 15);
    return date.toISOString();
  }, target.start);
  try {
    await page.waitForFunction(
      ({ id, start }) => {
        const state = JSON.parse(localStorage.getItem('wac-preview-v1'));
        return state.blocks.find((item) => item.id === id)?.start === start;
      },
      { id: target.blockId, start: later },
      { timeout: 8000 },
    );
  } catch (error) {
    const toast = await page.locator('#toast').textContent();
    throw new Error(`ArrowDown did not move 15 minutes. Toast: ${toast}. ${error.message}`);
  }
  await page.getByRole('tab', { name: /Work blocks/ }).focus();
  await page.keyboard.press('ArrowRight');
  await page.waitForFunction(
    () => document.querySelector('#calendar-tab').getAttribute('aria-selected') === 'true',
  );
  assert.equal(
    await page.evaluate((id) => {
      const state = JSON.parse(localStorage.getItem('wac-preview-v1'));
      return state.blocks.find((item) => item.id === id)?.start;
    }, target.blockId),
    later,
  );
}
try {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 1100 },
    timezoneId: 'America/Chicago',
  });
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`${process.env.WAC_PREVIEW_URL || 'http://127.0.0.1:8765'}/sidepanel.html`);
  await page.waitForSelector('.task-card');
  await finishOnboarding(page);
  assert.equal(await page.locator('.task-card').count(), 4);
  await page.getByRole('button', { name: 'Off', exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector('[data-mode=off]').getAttribute('aria-pressed') === 'true',
  );
  assert.equal(await page.locator('.effort-badge').count(), 0);
  await page.getByRole('button', { name: 'Tags', exact: true }).click();
  await page.waitForSelector('.effort-badge');
  assert.equal(
    await page.locator('.deadline-chip.pattern-medium,.deadline-chip.pattern-high').count(),
    0,
  );
  await page.getByRole('button', { name: 'Patterns', exact: true }).click();
  await page.waitForSelector('.deadline-chip.pattern-medium');
  await page.getByRole('button', { name: '+ Add task', exact: true }).click();
  await page.locator('#task-title').fill('User test · <img src=x onerror=alert(1)>');
  await page
    .locator('#task-form [name=description]')
    .fill('Read a research paper and write notes.');
  await page.locator('#task-estimate').fill('120');
  await page.getByRole('button', { name: 'Save assignment', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.task-card').length === 5);
  assert.equal(await page.locator('.task-card img').count(), 0);
  const taskCard = page.locator('.task-card').filter({ hasText: 'User test' });
  await taskCard.getByRole('button', { name: /high effort:/ }).click();
  await page.waitForFunction(() =>
    [...document.querySelectorAll('.task-card')]
      .find((c) => c.textContent.includes('User test'))
      ?.querySelector('.effort-badge')
      ?.textContent.toLowerCase()
      .includes('high'),
  );
  await taskCard.getByRole('button', { name: 'Find time ↗', exact: true }).click();
  await page.waitForSelector('#plan-dialog[open]');
  assert.equal(await page.locator('.proposal-item').count(), 2);
  await page.getByRole('button', { name: 'Save local plan', exact: true }).click();
  await page.waitForSelector('#plan-dialog[open]', { state: 'hidden' });
  await page.waitForFunction(() => document.querySelectorAll('#plan-list .plan-item').length === 2);
  const state = await page.evaluate(() => JSON.parse(localStorage.getItem('wac-preview-v1')));
  assert.equal(state.blocks.length, 2);
  assert.equal(
    state.blocks.reduce((n, b) => n + (new Date(b.end) - new Date(b.start)) / 60000, 0),
    120,
  );
  await page.getByRole('tab', { name: /Assignments/ }).click();
  await taskCard.getByRole('button', { name: /Edit User test/ }).click();
  await page.locator('#task-estimate').fill('60');
  await page.getByRole('button', { name: 'Save assignment', exact: true }).click();
  await page.waitForSelector('#task-error:not([hidden])');
  assert.match(await page.locator('#task-error').textContent(), /shorter/);
  await page.locator('#task-dialog .close-dialog').first().click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('[name=reminderCount]').selectOption('0');
  await page.getByRole('button', { name: 'Save preferences', exact: true }).click();
  await page.waitForSelector('#settings-dialog[open]', { state: 'hidden' });
  await page.getByRole('button', { name: /Connect Google Calendar/ }).click();
  await page.waitForSelector('#settings-dialog[open]');
  assert.equal(await page.locator('#calendar-guide').getAttribute('open'), '');
  assert.match(await page.locator('#calendar-connection-status').textContent(), /preview/);
  assert.doesNotMatch(
    await page.locator('#calendar-guide').textContent(),
    /Client ID|Google Cloud|configure-oauth|Developer mode/,
  );
  assert.equal(await page.locator('#settings-connect-button').isDisabled(), true);
  await page.locator('#settings-dialog .close-dialog').first().click();
  await page.getByRole('tab', { name: /Work blocks/ }).click();
  await page.getByRole('button', { name: 'Clear unpublished work blocks' }).click();
  await page.getByRole('button', { name: 'Clear blocks', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#block-count').textContent === '0');
  await page.getByRole('tab', { name: /Assignments/ }).click();
  // Plan two supplied tasks so the deliverable screenshot shows the central interaction.
  for (const title of ['Literature review', 'Neural network lab']) {
    await page
      .locator('.task-card')
      .filter({ hasText: title })
      .getByRole('button', { name: 'Find time ↗', exact: true })
      .click();
    await page.waitForSelector('#plan-dialog[open]');
    await page.getByRole('button', { name: 'Save local plan', exact: true }).click();
    await page.waitForSelector('#plan-dialog[open]', { state: 'hidden' });
    await page.getByRole('tab', { name: /Assignments/ }).click();
  }
  // Remove the injection-test task before making the clean preview.
  await taskCard.getByRole('button', { name: /Remove User test/ }).click();
  await page.getByRole('button', { name: 'Remove assignment', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.task-card').length === 4);
  await page.locator('#toast').evaluate((el) => {
    el.hidden = true;
  });
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click();
  await page.waitForSelector('#calendar-panel .week-calendar');
  assert.equal(await page.locator('#calendar-panel .week-calendar').isVisible(), true);
  assert.equal(await page.locator('.calendar-pane .week-calendar').count(), 1);
  await page.getByRole('tab', { name: /Assignments/ }).click();
  await page.screenshot({ path: `${artifactDir}/workspace-preview.png`, fullPage: true });
  await page.setViewportSize({ width: 380, height: 900 });
  await page.screenshot({ path: `${artifactDir}/sidepanel-preview.png`, fullPage: true });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('button', { name: '+ Add task', exact: true }).click();
  assert.equal(
    await page.evaluate(
      () =>
        document.querySelector('#task-dialog').scrollWidth <=
        document.querySelector('#task-dialog').clientWidth,
    ),
    true,
  );
  await page.setViewportSize({ width: 320, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.locator('#task-dialog .close-dialog').first().click();
  await exercisePlanDrag(page);
  // Check styling against a controlled Calendar-like DOM, including off-mode cleanup.
  const stylePage = await context.newPage();
  await stylePage.setContent(
    '<div data-eventid="a" title="original">WAC · CSCE 671 · Report</div><div data-eventid="b">Unrelated meeting</div>',
  );
  await stylePage.evaluate(() => {
    window.wacIndex = {
      tasks: [{ id: 't', effort: 'high', estimateMinutes: 180 }],
      blocks: [{ taskId: 't', googleEventId: 'a', googleSummary: 'WAC · CSCE 671 · Report' }],
      visualMode: 'patterns',
      collisions: [{ day: '2026-11-18', count: 3, minutes: 240 }],
    };
    window.styleListeners = [];
    window.chrome = {
      runtime: { sendMessage: async () => ({ ok: true, data: window.wacIndex }) },
      storage: { onChanged: { addListener: (fn) => window.styleListeners.push(fn) } },
    };
  });
  await stylePage.addScriptTag({ content: await readFile(`${root}/src/content.js`, 'utf8') });
  await stylePage.waitForSelector('.wac-effort-badge');
  assert.equal(await stylePage.locator('.wac-effort-badge').count(), 1);
  assert.equal(await stylePage.locator('#wac-collision-banner').count(), 0);
  assert.equal(await stylePage.locator('[data-eventid=b]').getAttribute('class'), null);
  await stylePage.evaluate(() => {
    window.wacIndex.visualMode = 'off';
    window.styleListeners.forEach((fn) => fn({ wacState: {} }, 'local'));
  });
  await stylePage.waitForSelector('.wac-effort-badge', { state: 'detached' });
  assert.equal(await stylePage.locator('[data-eventid=a]').getAttribute('title'), 'original');
  assert.deepEqual(errors, []);
  console.log(
    'PASS: desktop + 380/320px layouts; mode switching; safe task entry; edit validation; planning; settings; clear plan; plan-list drag; arrow move; effort name; pattern stripes; content-script styling and cleanup.',
  );
} finally {
  await browser.close();
}

if (process.env.WAC_PREVIEW_ONLY === '1') {
  console.log('PASS: preview only. Stopped before Extensions.loadUnpacked.');
  process.exit(0);
}

const profile = await mkdtemp(join(tmpdir(), 'wac-extension-test-'));
let extContext;
try {
  extContext = await chromium.launchPersistentContext(profile, {
    executablePath,
    channel: executablePath ? undefined : 'chromium',
    headless: true,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--enable-unsafe-extension-debugging'],
  });
  const session = await extContext.browser().newBrowserCDPSession();
  const result = await session.send('Extensions.loadUnpacked', { path: root });
  const id = result.id;
  const page = await extContext.newPage();
  const extErrors = [];
  page.on('pageerror', (e) => extErrors.push(e.message));
  // Stub Calendar page content for reuse checks. Chrome API-created tabs can make
  // their first request before Playwright attaches, so an unsigned profile may show sign-in.
  await extContext.route('https://calendar.google.com/**', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><title>Calendar navigation fixture</title><h1>Native Calendar placeholder</h1>',
    }),
  );
  await page.goto(`chrome-extension://${id}/sidepanel.html`);
  await page.waitForSelector('.task-card');
  await finishOnboarding(page);
  assert.equal(await page.locator('.task-card').count(), 4);
  assert.equal(await page.locator('.calendar-pane').isVisible(), false);
  await page.getByRole('tab', { name: 'Calendar', exact: true }).click();
  await page.waitForSelector('#calendar-panel .week-calendar');
  assert.equal(await page.locator('#calendar-panel .week-calendar').isVisible(), true);
  assert.equal(await page.locator('.calendar-pane').isVisible(), false);
  await page.getByRole('tab', { name: /Assignments/ }).click();
  assert.equal(await page.evaluate(() => chrome.runtime.id), id);
  assert.equal(
    (await page.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATE' }))).ok,
    true,
  );
  const manifest = JSON.parse(await readFile(`${root}/manifest.json`, 'utf8'));
  assert.equal(
    (await page.evaluate(() => chrome.runtime.sendMessage({ type: 'GET_STATE' }))).data.configured,
    Boolean(manifest.oauth2?.client_id),
  );
  await page
    .locator('.task-card')
    .first()
    .getByRole('button', { name: 'Find time ↗', exact: true })
    .click();
  await page.waitForSelector('#plan-dialog[open]');
  await page.getByRole('button', { name: 'Save local plan', exact: true }).click();
  await page.waitForSelector('#plan-dialog[open]', { state: 'hidden' });
  assert.ok(
    (await page.evaluate(() => chrome.storage.local.get('wacState'))).wacState.blocks.length > 0,
  );
  // The arrow opens native Calendar once and then reuses its existing account/date/view.
  const calendarPagePromise = extContext.waitForEvent('page');
  await page.getByRole('button', { name: 'Open Google Calendar', exact: true }).click();
  const calendarPage = await calendarPagePromise;
  await calendarPage.waitForURL(
    (url) => ['https://calendar.google.com', 'https://accounts.google.com'].includes(url.origin),
    { waitUntil: 'domcontentloaded' },
  );
  const existingUrl = 'https://calendar.google.com/calendar/u/1/r/month/2026/11/1';
  await calendarPage.goto(existingUrl);
  const pageCount = extContext.pages().length;
  await page.bringToFront();
  await page.getByRole('button', { name: 'Open Google Calendar', exact: true }).click();
  await page.waitForFunction(async () => {
    const tabs = await chrome.tabs.query({
      url: 'https://calendar.google.com/*',
      currentWindow: true,
    });
    return tabs.length === 1 && tabs[0].active;
  });
  assert.equal(extContext.pages().length, pageCount);
  assert.equal(calendarPage.url(), existingUrl);
  assert.ok(!extContext.pages().some((p) => p.url().includes('?workspace=1')));
  assert.deepEqual(extErrors, []);
  console.log(
    `PASS: actual unpacked extension ${id}, background storage, planning, sidebar-only layout, native Calendar navigation and tab reuse. No Google sign-in or API writes performed.`,
  );
} finally {
  if (extContext) await extContext.close();
  await rm(profile, { recursive: true, force: true });
}
