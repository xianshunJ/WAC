import { createController } from './controller.mjs';
import { createGoogleClient } from './google.mjs';

const execute = createController({
  load: async () => (await chrome.storage.local.get('wacState')).wacState,
  save: (state) => chrome.storage.local.set({ wacState: state }),
  google: createGoogleClient(),
});
const setPanelBehavior = () =>
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
chrome.runtime.onInstalled.addListener(setPanelBehavior);
chrome.runtime.onStartup.addListener(setPanelBehavior);
setPanelBehavior();
const calendarDragKey = 'wacCalendarDrag';
let calendarDragQueue = Promise.resolve();

async function handleCalendarDrag(message) {
  if (message.type === 'BEGIN_CALENDAR_DRAG') {
    if (typeof message.id !== 'string' || !/^[a-f\d-]{36}$/i.test(message.token))
      throw new Error('This work block could not be dragged.');
    await chrome.storage.session.set({
      [calendarDragKey]: { id: message.id, token: message.token, expires: Date.now() + 120000 },
    });
    return;
  }
  const { [calendarDragKey]: drag } = await chrome.storage.session.get(calendarDragKey);
  if (!drag || drag.token !== message.token || drag.expires < Date.now())
    throw new Error('This drag expired. Drag the work block again.');
  await chrome.storage.session.remove(calendarDragKey);
  const state = await execute({ type: 'MOVE_BLOCK', id: drag.id, start: message.start });
  const block = state.blocks.find((item) => item.id === drag.id);
  return {
    start: block.start,
    end: block.end,
    title: state.tasks.find((task) => task.id === block.taskId).title,
  };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message?.type === 'BEGIN_CALENDAR_DRAG' || message?.type === 'DROP_CALENDAR_BLOCK') {
    const allowed =
      message.type === 'BEGIN_CALENDAR_DRAG'
        ? sender.url === chrome.runtime.getURL('sidepanel.html')
        : sender.frameId === 0 && sender.url?.startsWith('https://calendar.google.com/');
    if (!allowed) {
      respond({ ok: false, error: 'Open WAC alongside Google Calendar to move this work block.' });
      return;
    }
    const result = calendarDragQueue.then(() => handleCalendarDrag(message));
    calendarDragQueue = result.catch(() => {});
    result.then(
      (data) => respond({ ok: true, data }),
      (error) => respond({ ok: false, error: error.message }),
    );
    return true;
  }
  // Calendar page scripts can read the styling index and update an effort label.
  // Every other change stays inside WAC.
  const contentAction = message?.type === 'GET_CONTENT_STATE' || message?.type === 'SET_EFFORT';
  if (sender.tab && !sender.url?.startsWith(chrome.runtime.getURL('')) && !contentAction) {
    respond({ ok: false, error: 'This action is only available inside WAC.' });
    return;
  }
  execute(message).then(
    (data) => respond({ ok: true, data }),
    (error) => respond({ ok: false, error: error.message }),
  );
  return true;
});
