import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { showGoogleCalendarBlock } from '../src/calendar-navigation.mjs';

const script = await readFile(new URL('../src/calendar-drop.js', import.meta.url), 'utf8');

test('Calendar drop uses the scrolled day column and its displayed time zone', async () => {
  const events = new Map();
  const messages = [];
  let localBlocks = [];
  const markers = [];
  const viewport = { top: 160, bottom: 780, width: 700 };
  const root = {
    querySelectorAll: () => [
      {
        dataset: { text: '(GMT+05:30) India Standard Time - Kolkata' },
        getBoundingClientRect: () => ({ width: 60 }),
      },
    ],
  };
  const grid = { closest: () => root, getBoundingClientRect: () => viewport };
  const column = {
    dataset: { datekey: '29043' }, // Thursday, November 19, 2026
    closest: () => grid,
    querySelector: () => ({}),
    getBoundingClientRect: () => ({ top: -52, height: 1152, left: 300, width: 120 }),
    isConnected: true,
  };
  let show;
  runInNewContext(script, {
    document: {
      addEventListener: (name, listener) => events.set(name, listener),
      body: { append: (marker) => markers.push(marker) },
      querySelectorAll: () => [column],
      createElement: () => ({
        classList: { toggle() {} },
        style: {},
        setAttribute() {},
        remove() {
          this.removed = true;
        },
      }),
    },
    chrome: {
      runtime: {
        id: 'wac',
        onMessage: { addListener: (listener) => (show = listener) },
        async sendMessage(message) {
          // The script asks once for unpublished blocks to draw; not part of the drop.
          if (message.type === 'GET_CONTENT_STATE') return { ok: true, data: { localBlocks } };
          messages.push({ ...message });
          if (message.type === 'DROP_CALENDAR_BLOCK')
            localBlocks = [
              { id: 'b1', start: message.start, end: '2026-11-19T06:15:00.000Z', title: 'Report' },
            ];
          return {
            ok: true,
            data: { start: message.start, end: '2026-11-19T06:15:00.000Z', title: 'Report' },
          };
        },
      },
    },
    window: { addEventListener() {} },
    requestAnimationFrame: (callback) => callback(),
    innerHeight: 900,
    setTimeout() {},
    clearTimeout() {},
  });
  const type = 'application/x-wac-work-block-60';
  const drag = {
    isTrusted: true,
    target: { closest: () => column },
    clientY: 468,
    dataTransfer: { types: [type], getData: (key) => (key === type ? 'drag-token' : '') },
    preventDefault() {},
    stopPropagation() {},
  };
  events.get('dragover')(drag);
  assert.equal(markers[0].style.top, '464px');
  assert.equal(markers[0].style.height, '48px');
  await events.get('drop')({ ...drag, isTrusted: false });
  assert.deepEqual(messages, []);
  await events.get('drop')(drag);
  assert.deepEqual(messages, [
    { type: 'DROP_CALENDAR_BLOCK', token: 'drag-token', start: '2026-11-19T05:15:00.000Z' },
  ]);
  assert.equal(markers[0].removed, true);
  // The dropped block stays drawn as a local plan instead of a short preview.
  const local = markers.find((marker) => marker.className?.includes('wac-calendar-local'));
  assert.match(local.textContent, /Report · local plan/);
  assert.equal(local.style.top, '464px');
  assert.notEqual(local.removed, true);
  assert.match(
    markers.find((marker) => marker.id === 'wac-calendar-status').textContent,
    /Local plan moved/,
  );
  let reply;
  show(
    { type: 'SHOW_CALENDAR_BLOCK', block: { ...messages[0], end: '2026-11-19T06:15Z' } },
    { id: 'wac' },
    (data) => (reply = { ...data }),
  );
  assert.deepEqual(reply, { visible: true, day: '2026/11/19' });

  const token = 'd234ac01-99ab-4a6c-b269-30619efaba09';
  const nativeDrag = {
    ...drag,
    dataTransfer: { types: ['text/plain'], getData: () => `wac-work-block:${token}` },
  };
  show({ type: 'CALENDAR_DRAG_STATE', token, duration: 60, active: true }, { id: 'wac' }, () => {});
  events.get('dragover')(nativeDrag);
  assert.equal(markers.at(-1).style.height, '48px');
  show({ type: 'CALENDAR_DRAG_STATE', token, active: false }, { id: 'wac' }, () => {});
  assert.equal(markers.at(-1).removed, true);
  await events.get('drop')(nativeDrag);
  assert.equal(messages.at(-1).token, token);
  await events.get('drop')({
    ...nativeDrag,
    dataTransfer: { ...nativeDrag.dataTransfer, getData: () => 'ordinary text' },
  });
  assert.equal(messages.length, 2);
});

test('showing a work block outside the visible week keeps the Calendar account in its tab', async () => {
  const url = 'https://calendar.google.com/calendar/u/1/r/month/2026/11/1?cid=selected';
  const updates = [];
  let loaded = false;
  const chrome = {
    tabs: {
      query: async () => [{ id: 7, active: true, url }],
      update: async (id, changes) => {
        updates.push({ id, ...changes });
        loaded ||= Boolean(changes.url);
        return { id, url };
      },
      sendMessage: async () => ({ visible: loaded, day: '2026/12/2' }),
    },
  };
  await showGoogleCalendarBlock({ start: '2026-12-02T14:00Z', end: '2026-12-02T15:00Z' }, chrome);
  assert.deepEqual(updates, [
    { id: 7, active: true },
    { id: 7, url: 'https://calendar.google.com/calendar/u/1/r/week/2026/12/2?cid=selected' },
  ]);
});

test('a Calendar drop script orphaned by an extension reload ignores drops', async () => {
  const events = new Map();
  let sent = 0;
  const chrome = {
    runtime: {
      id: 'wac',
      onMessage: { addListener() {} },
      async sendMessage(message) {
        if (message.type === 'GET_CONTENT_STATE') return { ok: true, data: { localBlocks: [] } };
        sent++;
        throw new Error('Extension context invalidated.');
      },
    },
  };
  runInNewContext(script, {
    document: {
      addEventListener: (name, listener) => events.set(name, listener),
      body: { append() {} },
      querySelectorAll: () => [],
      createElement: () => ({ classList: { toggle() {} }, style: {}, setAttribute() {} }),
    },
    chrome,
    window: { addEventListener() {} },
    setTimeout() {},
    clearTimeout() {},
  });
  delete chrome.runtime.id; // What Chrome does to a cut-off content script.
  let prevented = false;
  await events.get('drop')({
    isTrusted: true,
    preventDefault: () => (prevented = true),
    stopPropagation() {},
    dataTransfer: {
      types: ['text/plain'],
      getData: () => 'wac-work-block:12345678-1234-1234-1234-123456789abc',
    },
  });
  assert.equal(prevented, false, 'the fresh copy handles the drop instead');
  assert.equal(sent, 0);
});

test('a local plan marker can be dragged to another time on the Calendar page', async () => {
  const events = new Map();
  const messages = [];
  const markers = [];
  const root = {
    querySelectorAll: () => [
      {
        dataset: { text: '(GMT+05:30) India Standard Time - Kolkata' },
        getBoundingClientRect: () => ({ width: 60 }),
      },
    ],
  };
  const grid = {
    closest: () => root,
    getBoundingClientRect: () => ({ top: 160, bottom: 780, width: 700 }),
  };
  const column = {
    dataset: { datekey: '29043' }, // Thursday, November 19, 2026
    closest: () => grid,
    querySelector: () => ({}),
    getBoundingClientRect: () => ({ top: -52, height: 1152, left: 300, width: 120 }),
    isConnected: true,
  };
  column.closest = (selector) => (selector.includes('gridcell') ? column : grid);
  const block = {
    id: 'b1',
    start: '2026-11-19T03:30:00.000Z', // 9:00 AM in Kolkata
    end: '2026-11-19T04:30:00.000Z',
    title: 'Report',
  };
  runInNewContext(script, {
    document: {
      addEventListener: (name, listener) => events.set(name, listener),
      body: { append: (marker) => markers.push(marker) },
      querySelectorAll: () => [column],
      elementsFromPoint: () => [column],
      createElement: () => {
        const classes = new Set();
        const marker = {
          style: {},
          setAttribute() {},
          remove() {
            this.removed = true;
          },
          getBoundingClientRect: () => ({ top: 290 }),
          classList: {
            add: (name) => classes.add(name),
            remove: (name) => classes.delete(name),
            contains: (name) => classes.has(name) || marker.className?.includes(name),
            toggle() {},
          },
        };
        marker.closest = (selector) =>
          selector === '.wac-calendar-local' && marker.className?.includes('wac-calendar-local')
            ? marker
            : null;
        return marker;
      },
    },
    chrome: {
      runtime: {
        id: 'wac',
        onMessage: { addListener() {} },
        async sendMessage(message) {
          if (message.type === 'GET_CONTENT_STATE')
            return { ok: true, data: { localBlocks: [block] } };
          messages.push(JSON.parse(JSON.stringify(message)));
          return { ok: true };
        },
      },
    },
    window: { addEventListener() {} },
    requestAnimationFrame: (callback) => callback(),
    innerHeight: 900,
    setTimeout() {},
    clearTimeout() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  const local = markers.find((marker) => marker.className?.includes('wac-calendar-local'));
  assert.match(local.textContent, /Report · local plan/);
  const pointer = { button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {} };
  events.get('pointerdown')({ ...pointer, target: local, clientX: 340, clientY: 300 });
  events.get('pointermove')({ ...pointer, clientX: 340, clientY: 478 });
  const hover = markers.find((marker) => marker.className?.includes('wac-calendar-hover'));
  assert.equal(hover.style.top, '464px');
  await events.get('pointerup')(pointer);
  assert.deepEqual(messages, [{ type: 'MOVE_BLOCK', id: 'b1', start: '2026-11-19T05:15:00.000Z' }]);
});

test('Find time proposals show on Calendar and can be moved there without saving', async () => {
  const events = new Map();
  const messages = [];
  const markers = [];
  let stored = {
    wacPlanPreview: {
      taskId: 't1',
      title: 'Essay',
      blocks: [{ start: '2026-11-19T03:30:00.000Z', end: '2026-11-19T04:15:00.000Z' }],
    },
  };
  const root = {
    querySelectorAll: () => [
      {
        dataset: { text: '(GMT+05:30) India Standard Time - Kolkata' },
        getBoundingClientRect: () => ({ width: 60 }),
      },
    ],
  };
  const grid = {
    closest: () => root,
    getBoundingClientRect: () => ({ top: 160, bottom: 780, width: 700 }),
  };
  const column = {
    dataset: { datekey: '29043' },
    querySelector: () => ({}),
    getBoundingClientRect: () => ({ top: -52, height: 1152, left: 300, width: 120 }),
    isConnected: true,
  };
  column.closest = (selector) => (selector.includes('gridcell') ? column : grid);
  runInNewContext(script, {
    document: {
      addEventListener: (name, listener) => events.set(name, listener),
      body: { append: (marker) => markers.push(marker) },
      querySelectorAll: () => [column],
      elementsFromPoint: () => [column],
      createElement: () => {
        const marker = {
          style: {},
          setAttribute() {},
          remove() {
            this.removed = true;
          },
          getBoundingClientRect: () => ({ top: 290 }),
          classList: { add() {}, remove() {}, contains: () => false, toggle() {} },
        };
        marker.closest = (selector) =>
          selector === '.wac-calendar-local' && marker.className?.includes('wac-calendar-local')
            ? marker
            : null;
        return marker;
      },
    },
    chrome: {
      runtime: {
        id: 'wac',
        onMessage: { addListener() {} },
        async sendMessage(message) {
          if (message.type === 'GET_CONTENT_STATE') return { ok: true, data: { localBlocks: [] } };
          messages.push(message.type);
          return { ok: true };
        },
      },
      storage: {
        onChanged: { addListener() {} },
        local: {
          get: async (key) => ({ [key]: stored[key] }),
          set: async (value) => {
            stored = { ...stored, ...JSON.parse(JSON.stringify(value)) };
          },
        },
      },
    },
    window: { addEventListener() {} },
    requestAnimationFrame: (callback) => callback(),
    innerHeight: 900,
    setTimeout() {},
    clearTimeout() {},
  });
  await new Promise((resolve) => setImmediate(resolve));
  const proposed = markers.find((marker) => marker.className?.includes('wac-calendar-proposal'));
  assert.match(proposed.textContent, /Essay · proposed/);
  const pointer = { button: 0, pointerId: 1, preventDefault() {}, stopPropagation() {} };
  events.get('pointerdown')({ ...pointer, target: proposed, clientX: 340, clientY: 300 });
  events.get('pointermove')({ ...pointer, clientX: 340, clientY: 478 });
  await events.get('pointerup')(pointer);
  assert.deepEqual(messages, [], 'nothing is saved from the Calendar page');
  assert.deepEqual(stored.wacPlanPreview.blocks, [
    { start: '2026-11-19T05:15:00.000Z', end: '2026-11-19T06:00:00.000Z', manual: true },
  ]);
});
