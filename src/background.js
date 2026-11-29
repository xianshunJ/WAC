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
// After an install, update, or reload, scripts already running in open Calendar
// tabs are cut off from the extension. Give those tabs fresh copies so drag and
// effort labels keep working without a page refresh.
chrome.runtime.onInstalled.addListener(async () => {
  const { content_scripts: scripts = [] } = chrome.runtime.getManifest();
  const tabs = await chrome.tabs.query({ url: 'https://calendar.google.com/*' }).catch(() => []);
  for (const tab of tabs)
    for (const script of scripts) {
      const target = { tabId: tab.id };
      await chrome.scripting
        .insertCSS({ target, files: script.css || [] })
        .then(() => chrome.scripting.executeScript({ target, files: script.js || [] }))
        .catch(() => {}); // Tabs that are discarded or still loading pick it up on next load.
    }
});
chrome.runtime.onStartup.addListener(setPanelBehavior);
setPanelBehavior();
const calendarDragKey = 'wacCalendarDrag';
let calendarDragQueue = Promise.resolve();

// A Find time card dropped on Calendar: change that proposed block's time.
// Nothing is saved; WAC's Find time dialog follows the change and checks it.
async function moveProposedBlock({ taskId, index, minutes }, startIso) {
  const { wacPlanPreview: preview } = await chrome.storage.local.get('wacPlanPreview');
  if (!preview || preview.taskId !== taskId || !preview.blocks?.[index])
    throw new Error('Find time is closed. Open it again in WAC, then drag the block.');
  const start = new Date(startIso);
  if (!Number.isFinite(start.getTime())) throw new Error('Choose a valid time.');
  const end = new Date(start.getTime() + minutes * 60000);
  const blocks = preview.blocks.map((block, i) =>
    i === index ? { start: start.toISOString(), end: end.toISOString(), manual: true } : block,
  );
  await chrome.storage.local.set({ wacPlanPreview: { ...preview, blocks } });
  return {
    start: start.toISOString(),
    end: end.toISOString(),
    title: preview.title,
    proposed: true,
  };
}
async function handleCalendarDrag(message) {
  if (message.type === 'BEGIN_CALENDAR_DRAG') {
    // Either a saved work block (id) or a proposed one from Find time (taskId + minutes).
    const proposal = message.proposal;
    const valid = proposal
      ? typeof proposal.taskId === 'string' &&
        Number.isInteger(proposal.index) &&
        Number.isInteger(proposal.minutes)
      : typeof message.id === 'string';
    if (!valid || !/^[a-f\d-]{36}$/i.test(message.token))
      throw new Error('This work block could not be dragged.');
    await chrome.storage.session.set({
      [calendarDragKey]: {
        id: proposal ? null : message.id,
        proposal: proposal
          ? { taskId: proposal.taskId, index: proposal.index, minutes: proposal.minutes }
          : null,
        token: message.token,
        expires: Date.now() + 120000,
      },
    });
    return;
  }
  const { [calendarDragKey]: drag } = await chrome.storage.session.get(calendarDragKey);
  if (!drag || drag.token !== message.token || drag.expires < Date.now())
    throw new Error('This drag expired. Drag the work block again.');
  await chrome.storage.session.remove(calendarDragKey);
  if (drag.proposal) return moveProposedBlock(drag.proposal, message.start);
  const id = drag.id;
  const state = await execute({ type: 'MOVE_BLOCK', id, start: message.start });
  const block = state.blocks.find((item) => item.id === id);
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
  // Calendar page scripts can read the styling index, update an effort label,
  // and move an unpublished block (the same checks as in WAC apply). Every other
  // change stays inside WAC.
  const contentAction = ['GET_CONTENT_STATE', 'SET_EFFORT', 'MOVE_BLOCK'].includes(message?.type);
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
