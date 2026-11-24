import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { showGoogleCalendarBlock } from '../src/calendar-navigation.mjs';

const script = await readFile(new URL('../src/calendar-drop.js', import.meta.url), 'utf8');

test('Calendar drop uses the scrolled day column and its displayed time zone', async () => {
  const events = new Map();
  const messages = [];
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
          messages.push({ ...message });
          return {
            ok: true,
            data: { start: message.start, end: '2026-11-19T06:15:00.000Z', title: 'Report' },
          };
        },
      },
    },
    window: { addEventListener() {} },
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
  const preview = markers.find((marker) => marker.className?.includes('wac-calendar-preview'));
  assert.match(preview.textContent, /Report/);
  assert.equal(preview.style.top, '464px');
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
