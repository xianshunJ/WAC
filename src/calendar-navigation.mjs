export const GOOGLE_CALENDAR_URL = 'https://calendar.google.com/calendar/';
export const WORK_BLOCK_DRAG_TYPE = 'application/x-wac-work-block';
export const WORK_BLOCK_DRAG_TEXT = 'wac-work-block:';

export async function notifyCalendarDrag(drag, active, chromeApi = globalThis.chrome) {
  const [tab] = await chromeApi.tabs.query({
    url: 'https://calendar.google.com/*',
    currentWindow: true,
    active: true,
  });
  if (tab)
    await chromeApi.tabs.sendMessage(tab.id, {
      type: 'CALENDAR_DRAG_STATE',
      ...drag,
      active,
    });
}

export function calendarUrlFor(account) {
  const url = new URL(GOOGLE_CALENDAR_URL + 'r');
  if (account) url.searchParams.set('authuser', account);
  return url.href;
}
export async function openGoogleCalendar(chromeApi = globalThis.chrome, account = null) {
  // Keep the user's account, date, and view when Calendar is already open.
  // Staying in this window also keeps the global WAC side panel alongside it.
  const tabs = await chromeApi.tabs.query({
    url: 'https://calendar.google.com/*',
    currentWindow: true,
  });
  const existing =
    tabs.find((tab) => tab.active) ||
    tabs.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
  if (existing) return chromeApi.tabs.update(existing.id, { active: true });
  return chromeApi.tabs.create({
    url: account ? calendarUrlFor(account) : GOOGLE_CALENDAR_URL,
    active: true,
  });
}

export async function showGoogleCalendarBlock(block, chromeApi = globalThis.chrome) {
  const tab = await openGoogleCalendar(chromeApi);
  const message = { type: 'SHOW_CALENDAR_BLOCK', block };
  const show = () => chromeApi.tabs.sendMessage(tab.id, message).catch(() => null);
  let result = await show();
  if (result?.visible) return;

  const date = new Date(block.start);
  const day = result?.day || [date.getFullYear(), date.getMonth() + 1, date.getDate()].join('/');
  const url = new URL(tab.pendingUrl || tab.url || GOOGLE_CALENDAR_URL);
  const route = url.pathname.match(/^\/calendar\/(?:u\/\d+\/)?r(?=\/|$)/)?.[0] || '/calendar/r';
  url.pathname = `${route}/week/${day}`;
  url.hash = '';
  if (url.href !== (tab.pendingUrl || tab.url))
    await chromeApi.tabs.update(tab.id, { url: url.href });

  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    result = await show();
    if (result?.visible) return;
  }
  throw new Error(
    'Could not highlight this work block. Open its week in Google Calendar and try again.',
  );
}
