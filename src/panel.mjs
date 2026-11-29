import { send, subscribe, isExtension } from './bridge.mjs';
import {
  openGoogleCalendar,
  notifyCalendarDrag,
  showGoogleCalendarBlock,
  GOOGLE_CALENDAR_URL,
  WORK_BLOCK_DRAG_TYPE,
  WORK_BLOCK_DRAG_TEXT,
} from './calendar-navigation.mjs';
import { DEFAULT_PROFILE } from './profile.mjs';
import { calibrateAnalysis, calibrationFor, calibrationNote, learnFactors } from './history.mjs';
import { analyzeAssignment } from './analysis-client.mjs';
import {
  AI_PRESETS,
  DEFAULT_AI_CONNECTION,
  analyzeWithConnection,
  clearConnection,
  listModels,
  loadConnection,
  maskKey,
  normalizeBaseUrl,
  saveConnection,
} from './ai-connection.mjs';
import {
  attachmentMetadata,
  MAX_TEXT_LENGTH,
  MAX_FILE_BYTES,
  tightRange,
} from './analysis-contract.mjs';
import {
  TYPES,
  estimateTask,
  tierTag,
  formatMinutes,
  plannedMinutes,
  blockDuration,
  dayKey,
  localInput,
  startOfWeek,
  addDays,
  atHour,
  demoBusy,
  collisionDays,
  dateFromKey,
  submissionLabel,
  tierLabel,
} from './core.mjs';

const $ = (selector) => document.querySelector(selector);
if (isExtension) document.documentElement.classList.add('extension-panel');
const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char],
  );
const dateLabel = (date) =>
  new Date(date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
const timeLabel = (date) =>
  new Date(date).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const longDate = (date) =>
  new Date(date).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
// A narrow side panel shows five days so each column stays readable.
const narrowCalendar = matchMedia('(max-width: 699px)');
const visibleDays = () => (narrowCalendar.matches ? 5 : 7);
// First visible day that keeps `date` on screen: Monday, or later in narrow
// view when the date is on a weekend.
function weekStartFor(date) {
  const monday = startOfWeek(date);
  if (!narrowCalendar.matches) return monday;
  const day = new Date(date);
  day.setHours(0, 0, 0, 0);
  const offset = Math.round((day - monday) / 86400000);
  return offset < 5 ? monday : addDays(monday, offset - 4);
}
let state,
  configured = false,
  week = weekStartFor(new Date());
let weekFocused = false,
  popover = null,
  suppressClick = false,
  drag = null;
let editId = null,
  proposal = null,
  publishingIds = [],
  activeTab = 'tasks';
let toastTimer, refreshTimer, confirmCallback;
let calendarDrag;
let accountChoice = false;
let aiConnection = null,
  aiTestGeneration = 0;
let draftAnalysis = null,
  attachedFile = null,
  attachedMetadata = null,
  analysisAbort = null,
  analysisGeneration = 0,
  formRevision = 0,
  planningTaskId = null,
  attachmentSelection = null;

function toast(message, error = false) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').classList.toggle('error', error);
  $('#toast').hidden = false;
  toastTimer = setTimeout(
    () => {
      $('#toast').hidden = true;
    },
    error ? 8000 : 4500,
  );
}
async function refresh() {
  const result = await send('GET_STATE');
  state = result.state;
  configured = result.configured;
  accountChoice = result.accountChoice;
  render();
}
async function work(button, action, errorSelector) {
  if (button?.disabled) return;
  if (button) button.disabled = true;
  if (errorSelector) $(errorSelector).hidden = true;
  try {
    await action();
  } catch (error) {
    if (errorSelector) {
      $(errorSelector).textContent = error.message;
      $(errorSelector).hidden = false;
    } else toast(error.message, true);
  } finally {
    if (button) button.disabled = false;
    try {
      await refresh();
    } catch (error) {
      toast(error.message, true);
    }
  }
}
function canvasMeta(task) {
  const bits = [
    task.pointsPossible != null ? `${task.pointsPossible} pts` : '',
    submissionLabel(task.submissionTypes?.[0]),
  ].filter(Boolean);
  return bits.length ? `<span class="dot"></span><span>${escape(bits.join(' · '))}</span>` : '';
}
function dueText(task) {
  const hours = (new Date(task.due) - new Date()) / 3600000;
  if (task.completed) return '<span class="due-label">Complete</span>';
  if (hours < 0) return '<span class="due-label overdue">Overdue</span>';
  const text = hours < 24 ? `Due ${Math.ceil(hours)}h from now` : `Due ${dateLabel(task.due)}`;
  return `<span class="due-label ${hours < 48 ? 'urgent' : ''}">${escape(text)}</span>`;
}
function renderTask(task) {
  const planned = plannedMinutes(task.id, state.blocks);
  const mode = state.settings.visualMode;
  const hasPublished = state.blocks.some((b) => b.taskId === task.id && b.googleEventId);
  return `<article class="task-card ${task.completed ? 'completed' : ''}" style="--course-color:${escape(task.color)}">
    <div class="task-top"><span class="course-label">${escape(task.course)}</span><span class="task-top-right">${dueText(task)}<button class="task-delete" data-action="delete" data-id="${task.id}" title="${hasPublished ? 'Delete published events in Calendar and refresh first' : 'Remove assignment'}" aria-label="Remove ${escape(task.title)}">×</button></span></div>
    <div class="task-heading"><button class="complete-button" data-action="complete" data-id="${task.id}" aria-pressed="${task.completed}" aria-label="${task.completed ? 'Mark incomplete' : 'Complete'}: ${escape(task.title)}">${task.completed ? '<span>✓</span>' : ''}</button><h3><button type="button" class="task-open" data-action="edit" data-id="${task.id}" title="Open details" aria-label="Open ${escape(task.title)}">${escape(task.title)}</button></h3>${mode !== 'off' ? `<button type="button" class="effort-badge ${task.effort}" data-action="inspect" data-id="${task.id}" aria-haspopup="dialog" title="Change effort" aria-label="${tierLabel(task.effort)} effort. Change effort for ${escape(task.title)}">${tierTag(task.effort)} ${tierLabel(task.effort)} <span aria-hidden="true">▾</span></button>` : ''}</div>
    ${task.analysis ? `<p class="task-analysis-note">${task.analysis.provider === 'demo' ? 'Demo draft · no AI call' : `${task.analysis.provider === 'connected' ? `✳ ${escape(task.analysis.model || 'AI')} · ` : ''}Complexity: ${escape(task.analysis.complexity)}`} · ${formatMinutes(task.analysis.estimate.lowMinutes)}–${formatMinutes(task.analysis.estimate.highMinutes)}</p>` : ''}
    ${task.attachment ? `<p class="task-attachment">📎 ${escape(task.attachment.name)}</p>` : ''}
    ${planned ? `<div class="progress-track" aria-label="${Math.min(100, Math.round((planned / task.estimateMinutes) * 100))}% planned"><span style="width:${Math.min(100, (planned / task.estimateMinutes) * 100)}%"></span></div>` : ''}
    <div class="task-bottom"><div class="task-meta"><span>${formatMinutes(task.estimateMinutes)} ${task.analysis ? (task.analysis.estimate.minutes !== task.estimateMinutes ? 'your estimate' : task.analysis.provider === 'demo' ? 'demo estimate' : 'AI estimate') : 'estimated'}</span><span class="dot"></span><span>${planned ? `${formatMinutes(planned)} planned` : 'Not planned'}</span>${canvasMeta(task)}</div><div class="task-actions"><button class="plan-button" data-action="plan" data-id="${task.id}" ${task.completed || planned >= task.estimateMinutes ? 'disabled' : ''}>${planned >= task.estimateMinutes ? '✓ Planned' : 'Find time ↗'}</button></div></div>
  </article>`;
}
function safeGoogleLink(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' &&
      (u.hostname === 'google.com' || u.hostname.endsWith('.google.com'))
      ? escape(u.href)
      : '';
  } catch {
    return '';
  }
}
function render() {
  const now = new Date();
  const active = state.tasks.filter((t) => !t.completed);
  const total = active.reduce((n, t) => n + t.estimateMinutes, 0);
  const planned = active.reduce((n, t) => n + plannedMinutes(t.id, state.blocks), 0);
  const dueSoon = active.filter(
    (t) => new Date(t.due) >= now && new Date(t.due) <= addDays(now, 7),
  );
  $('#total-effort').textContent = formatMinutes(total);
  $('#planned-effort').textContent = formatMinutes(planned);
  $('#due-count').textContent = dueSoon.length;
  $('#task-count').textContent = active.length;
  $('#block-count').textContent = state.blocks.length;
  if (!weekFocused) {
    weekFocused = true;
    const thisWeek = startOfWeek(now);
    const visible = state.tasks.some(
      (task) => !task.completed && startOfWeek(new Date(task.due)).getTime() === thisWeek.getTime(),
    );
    const upcoming = state.tasks
      .filter((task) => !task.completed && new Date(task.due) >= thisWeek)
      .sort((a, b) => new Date(a.due) - new Date(b.due))[0];
    if (!visible && upcoming) week = weekStartFor(new Date(upcoming.due));
  }
  paintWorkloadNotice();
  const sorted = [...state.tasks].sort(
    (a, b) => Number(a.completed) - Number(b.completed) || new Date(a.due) - new Date(b.due),
  );
  $('#task-list').innerHTML = sorted.length
    ? sorted.map(renderTask).join('')
    : '<div class="empty-state"><strong>A little breathing room.</strong>Add an assignment or load examples to get started.</div>';
  $('#plan-list').innerHTML = state.blocks.length
    ? (isExtension && state.blocks.some((block) => !block.googleEventId)
        ? '<p class="fine-print plan-calendar-hint">Drag a local block to Google Calendar’s week view, or click its card to see the time there.</p>'
        : '') +
      [...state.blocks]
        .sort((a, b) => new Date(a.start) - new Date(b.start))
        .map((block) => {
          const task = state.tasks.find((t) => t.id === block.taskId);
          const link = safeGoogleLink(block.htmlLink);
          const startDate = new Date(block.start);
          const title = escape(task?.title || 'Work block');
          const canDrag = isExtension && !block.googleEventId && task && !task.completed;
          return `<article class="plan-item"${isExtension ? ` data-calendar-block-id="${escape(block.id)}"` : ''}${canDrag ? ' draggable="true"' : ''}><div class="plan-date"><span>${escape(startDate.toLocaleDateString('en-US', { month: 'short' }))}</span><strong>${startDate.getDate()}</strong></div><div><h3>${isExtension ? `<button type="button" class="plan-focus" title="Show this time in Google Calendar">${title}</button>` : title}</h3><p>${escape(timeLabel(block.start))}–${escape(timeLabel(block.end))} · ${formatMinutes(blockDuration(block))}</p><p>${escape(task?.course || '')}</p></div><div class="plan-actions">${block.googleEventId ? '' : `<button type="button" class="text-button plan-move" data-action="earlier" data-block-id="${block.id}">Earlier</button>`}<span class="plan-state">${block.googleEventId ? (link ? `<a href="${link}" target="_blank" rel="noopener noreferrer">In Calendar ↗</a>` : 'In Calendar') : 'Local plan'}</span></div></article>`;
        })
        .join('') +
      `<button class="text-button" id="clear-local-plans">Clear unpublished work blocks</button>`
    : '<div class="empty-state"><strong>Start small. Start a little earlier.</strong>Choose “Find time” on an assignment to break it into manageable work blocks.</div>';
  for (const button of document.querySelectorAll('[data-mode]'))
    button.setAttribute('aria-pressed', button.dataset.mode === state.settings.visualMode);
  $('#connection-status').classList.toggle('connected', state.google.connected);
  $('#connection-status').innerHTML =
    `<i></i> ${state.google.connected ? 'Google connected' : 'Demo workspace'}`;
  $('#connection-status').title = state.google.account
    ? `WAC reads and writes the primary calendar of ${state.google.account}`
    : '';
  $('#google-description').textContent = state.google.connected
    ? state.google.account
      ? state.google.account
      : 'Connected'
    : 'Not connected · demo week';
  $('#connect-button').hidden = state.google.connected;
  $('#refresh-button').hidden = !state.google.connected;
  $('#publish-button').hidden = !state.google.connected;
  $('#publish-button').disabled = !state.blocks.some((b) => !b.googleEventId);
  document.querySelector('.google-card').classList.toggle('connected', state.google.connected);
  updateConnectionGuide();
  renderAiConnection();
  renderCalendar();
  if (popover) renderPopover();
}
function paintWorkloadNotice() {
  const now = new Date();
  const active = state.tasks.filter((task) => !task.completed);
  const nextCollision = collisionDays(state.tasks, state.settings.dailyLimit)[0];
  const overdue = active.filter((task) => new Date(task.due) < now).length;
  $('#workload-notice').hidden = !nextCollision && !overdue;
  if (nextCollision) {
    const when = dateFromKey(nextCollision.day);
    const unplanned = nextCollision.tasks.some(
      (task) => plannedMinutes(task.id, state.blocks) < task.estimateMinutes,
    );
    const advice = unplanned ? 'Use Find time to start earlier.' : '';
    const showWeek = when < week || when >= addDays(week, visibleDays());
    $('#workload-notice').innerHTML =
      `<strong>Busy ${escape(when.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' }))}</strong> ${nextCollision.tasks.length} deadlines · ${formatMinutes(nextCollision.minutes)} of work. ${advice}${showWeek ? ` <button type="button" class="text-button" data-action="show-day" data-day="${escape(nextCollision.day)}">Show that week</button>` : ''}`;
  } else if (overdue)
    $('#workload-notice').textContent =
      `${overdue} overdue assignment${overdue > 1 ? 's' : ''}. Update the deadline before finding new work time.`;
}
function renderCalendar() {
  for (const root of document.querySelectorAll('[data-calendar-root]')) paintWeek(root);
}
function paintWeek(root) {
  if (!narrowCalendar.matches) week = startOfWeek(week);
  const days = Array.from({ length: visibleDays() }, (_, i) => addDays(week, i));
  const today = dayKey(new Date());
  const title = root.querySelector('[data-week-title]');
  if (title)
    title.textContent = `${week.toLocaleDateString('en-US', { month: 'long' })} ${week.getFullYear()}`;
  const subtitle = root.querySelector('[data-week-subtitle]');
  if (subtitle)
    subtitle.textContent = `${dateLabel(week)} – ${dateLabel(days.at(-1))} · ${Intl.DateTimeFormat().resolvedOptions().timeZone}`;
  const mode = state.settings.visualMode;
  const busy = state.google.connected ? state.calendarEvents.filter((e) => !e.wac) : demoBusy(week);
  const events = [
    ...busy.map((e) => ({ ...e, work: false })),
    ...state.blocks.map((b) => ({
      ...b,
      work: true,
      task: state.tasks.find((t) => t.id === b.taskId),
    })),
  ];
  const collisions = collisionDays(state.tasks, state.settings.dailyLimit);
  const loadRow =
    mode !== 'off' && days.some((day) => collisions.some((group) => group.day === dayKey(day)))
      ? `<div class="week-load"><div class="deadline-gutter">BUSY</div>${days
          .map((day) => {
            const hit = collisions.find((group) => group.day === dayKey(day));
            return `<div class="banner-day">${hit ? `<p class="collision-banner"><strong>Busy</strong> ${hit.tasks.length} due · ${formatMinutes(hit.minutes)}</p>` : ''}</div>`;
          })
          .join('')}</div>`
      : '';
  const grid = root.querySelector('[data-calendar]');
  grid?.style.setProperty('--days', days.length);
  if (grid)
    grid.innerHTML = `<div class="week-head"><div></div>${days.map((day) => `<div class="day-heading ${dayKey(day) === today ? 'today' : ''}"><span>${day.toLocaleDateString('en-US', { weekday: 'short' })}</span><strong>${day.getDate()}</strong></div>`).join('')}</div>
    ${loadRow}<div class="week-deadlines"><div class="deadline-gutter">DUE</div>${days
      .map((day) => {
        const due = state.tasks.filter((t) => !t.completed && dayKey(t.due) === dayKey(day));
        return `<div class="deadline-day">${due.map((t) => `<button class="deadline-chip ${mode !== 'off' && t.effort === 'high' ? 'heavy' : ''} ${mode === 'patterns' ? `pattern-${t.effort}` : ''}" data-action="inspect" data-id="${t.id}" title="${escape(`${t.title} · ${tierLabel(t.effort)} · ${formatMinutes(t.estimateMinutes)} estimated · due ${timeLabel(t.due)}`)}">${mode !== 'off' ? `${tierTag(t.effort)} ` : ''}${escape(t.title)}</button>`).join('')}${busy
          .filter((e) => e.allDay && dayKey(e.start) <= dayKey(day) && dayKey(e.end) > dayKey(day))
          .map(
            (e) =>
              `<span class="deadline-chip" title="${escape(e.title)}">${escape(e.title)}</span>`,
          )
          .join('')}</div>`;
      })
      .join(
        '',
      )}</div><div class="week-body"><div class="time-gutter">${Array.from({ length: 14 }, (_, i) => `<span class="time-label" style="top:${i * 52}px">${i + 8 > 12 ? i - 4 : i + 8}${i + 8 >= 12 ? 'p' : 'a'}</span>`).join('')}</div>${days
      .map((day) => {
        const visible = events.filter(
          (e) => !e.allDay && dayKey(e.start) <= dayKey(day) && dayKey(e.end) >= dayKey(day),
        );
        const positioned = visible
          .map((event) => {
            const start = new Date(event.start),
              end = new Date(event.end);
            const startMinute =
              dayKey(start) < dayKey(day) ? 0 : start.getHours() * 60 + start.getMinutes();
            const endMinute =
              dayKey(end) > dayKey(day) ? 1440 : end.getHours() * 60 + end.getMinutes();
            return { ...event, from: Math.max(480, startMinute), to: Math.min(1320, endMinute) };
          })
          .filter((e) => e.to > e.from)
          .sort((a, b) => a.from - b.from || b.to - a.to);
        // Assign overlapping events separate columns, including real-calendar overlaps.
        let cluster = [],
          clusterEnd = -1;
        const placeCluster = () => {
          const ends = [];
          for (const event of cluster) {
            let col = ends.findIndex((end) => end <= event.from);
            if (col < 0) col = ends.length;
            ends[col] = event.to;
            event.col = col;
          }
          for (const event of cluster) event.columns = ends.length;
        };
        for (const event of positioned) {
          if (event.from >= clusterEnd) {
            placeCluster();
            cluster = [];
            clusterEnd = -1;
          }
          cluster.push(event);
          clusterEnd = Math.max(clusterEnd, event.to);
        }
        placeCluster();
        return `<div class="day-lane ${dayKey(day) === today ? 'today' : ''}" data-day="${dayKey(day)}">${positioned
          .map((e) => {
            const title = e.work ? e.task?.title || 'Work block' : e.title;
            const top = ((e.from - 480) / 60) * 52,
              height = ((e.to - e.from) / 60) * 52;
            const movable = Boolean(e.work && e.task && e.id && !e.googleEventId);
            const action =
              e.work && e.task
                ? `data-action="inspect" data-id="${e.task.id}" data-block-id="${e.id}"${movable ? ` data-drag-block="${e.id}"` : ''}`
                : '';
            return `<button class="calendar-event ${e.work ? 'work' : ''} ${movable ? 'movable' : ''} ${e.work && mode === 'patterns' ? `pattern-${e.task?.effort}` : ''}" ${action} style="top:${top}px;height:${height}px;left:calc(${(e.col / e.columns) * 100}% + 3px);width:calc(${100 / e.columns}% - 6px);right:auto" title="${escape(`${title} · ${timeLabel(e.start)}–${timeLabel(e.end)}${e.task ? ` · ${tierLabel(e.task.effort)}` : ''}`)}"><strong>${escape(title)}</strong>${height > 28 ? `<small>${escape(timeLabel(e.start))}</small>` : ''}${e.work && mode !== 'off' && height > 36 ? `<span class="event-effort">${tierTag(e.task?.effort)} ${tierLabel(e.task?.effort)}</span>` : ''}</button>`;
          })
          .join('')}</div>`;
      })
      .join('')}</div>`;
  const note = root.querySelector('[data-calendar-note]');
  if (note)
    note.textContent = state.google.connected
      ? 'From your primary Google Calendar'
      : 'Sample classes (demo)';
  const hint = root.querySelector('[data-calendar-hint]');
  if (hint)
    hint.textContent = state.blocks.some((block) => !block.googleEventId)
      ? 'Drag a block to move it'
      : '';
  const busyButton = root.querySelector('[data-week-nav="busy"]');
  const nextHit = collisions[0];
  if (busyButton) {
    busyButton.hidden = !nextHit;
    if (nextHit) {
      busyButton.dataset.day = nextHit.day;
      busyButton.textContent = `Busy ${dateFromKey(nextHit.day).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
    }
  }
}
function setTab(tab, focus = false) {
  activeTab = tab;
  for (const name of ['tasks', 'plan', 'calendar']) {
    const selected = tab === name;
    const button = $(`#${name}-tab`);
    button.setAttribute('aria-selected', selected);
    button.tabIndex = selected ? 0 : -1;
  }
  $('#task-list').hidden = tab !== 'tasks';
  $('#plan-list').hidden = tab !== 'plan';
  $('#calendar-panel').hidden = tab !== 'calendar';
  if (focus) $(`#${tab}-tab`).focus();
}
function updateEstimate() {
  try {
    const data = Object.fromEntries(new FormData($('#task-form')));
    const estimate = draftAnalysis
      ? {
          low: draftAnalysis.estimate.lowMinutes,
          high: draftAnalysis.estimate.highMinutes,
          minutes: draftAnalysis.estimate.minutes,
          reason: [draftAnalysis.reasons.join(' '), draftAnalysis.learnedNote]
            .filter(Boolean)
            .join(' '),
        }
      : estimateTask({ ...data, profile: state.profile, history: state.history });
    $('#estimate-value').textContent =
      `${formatMinutes(estimate.low)}–${formatMinutes(estimate.high)}`;
    $('#estimate-reason').textContent = estimate.reason;
    $('.estimate-preview small').textContent = draftAnalysis
      ? draftAnalysis.provider === 'demo'
        ? 'Sample suggestion. No model was used.'
        : 'AI suggestion. Your experience gets the final say.'
      : 'Rule-based starting point. Your experience gets the final say.';
    $('#task-estimate').placeholder = `${estimate.minutes} min · suggested`;
    $('#size-label').textContent = `Number of ${TYPES[data.type].unit}`;
    $('#text-count').textContent =
      `${String(data.description || '').length.toLocaleString()} / 60,000 characters`;
  } catch (error) {
    $('#estimate-value').textContent = '—';
    $('#estimate-reason').textContent = error.message;
  }
}
function openTask(id = null) {
  editId = id;
  const form = $('#task-form');
  form.reset();
  const task = state.tasks.find((t) => t.id === id);
  analysisAbort?.abort();
  analysisGeneration++;
  formRevision = 0;
  attachedFile = null;
  attachedMetadata = task?.attachment || null;
  draftAnalysis = task?.analysis || null;
  $('#analyze-assignment').disabled = false;
  $('#assignment-file').value = '';
  $('#analysis-error').hidden = true;
  $('#analysis-progress').textContent = '';
  form.elements.course.value = task?.course || '';
  $('#task-dialog-title').textContent = task
    ? 'Your experience gets the final say.'
    : 'A little detail. A clearer plan.';
  if (task)
    for (const key of [
      'title',
      'course',
      'description',
      'type',
      'size',
      'familiarity',
      'estimateMinutes',
      'effort',
    ])
      form.elements[key].value = task[key];
  form.elements.pointsPossible.value = task?.pointsPossible ?? '';
  form.elements.submissionType.value = task?.submissionTypes?.[0] || '';
  form.elements.taskReminderCount.value = Number.isInteger(task?.reminderCount)
    ? String(task.reminderCount)
    : 'default';
  $('#task-due').value = localInput(task ? new Date(task.due) : atHour(addDays(new Date(), 3), 23));
  document.querySelector('.more-details').open = Boolean(
    task &&
    (task.pointsPossible != null ||
      task.submissionTypes?.length ||
      Number.isInteger(task.reminderCount)),
  );
  renderAnalyzeAction();
  $('#task-error').hidden = true;
  renderAttachment();
  renderAnalysis();
  updateEstimate();
  $('#task-dialog').showModal();
}
function openProfile(firstUse = false) {
  const profile = state.profile || DEFAULT_PROFILE;
  const form = $('#profile-form');
  for (const [key, value] of Object.entries(DEFAULT_PROFILE))
    form.elements[key].value = profile[key] ?? value;
  $('#skip-profile').hidden = !firstUse;
  $('#profile-error').hidden = true;
  $('#profile-dialog').showModal();
}
function renderAttachment() {
  $('#attachment-details').hidden = !attachedMetadata;
  $('#attachment-name').textContent = attachedMetadata
    ? `${attachedMetadata.name} · ${Math.ceil(attachedMetadata.size / 1024)} KB${attachedFile ? '' : ' · reattach to analyze again'}`
    : '';
}
function renderAnalysis() {
  $('#analysis-result').hidden = !draftAnalysis;
  if (!draftAnalysis) return;
  $('#analysis-source').textContent =
    draftAnalysis.provider === 'demo'
      ? 'Demo draft · no AI call made'
      : draftAnalysis.provider === 'connected'
        ? `AI task draft · ${draftAnalysis.model}`
        : 'AI task draft';
  $('#analysis-complexity').textContent = `Complexity: ${draftAnalysis.complexity}`;
  $('#analysis-summary').textContent = draftAnalysis.summary;
  $('#analysis-steps').innerHTML = draftAnalysis.steps
    .map(
      (step) =>
        `<div class="analysis-step"><span>${escape(step.title)}</span><span>${formatMinutes(step.minutes)}</span></div>`,
    )
    .join('');
  $('#analysis-context').innerHTML = ['reasons', 'assumptions', 'questions']
    .filter((key) => draftAnalysis[key].length)
    .map(
      (key) =>
        `<div class="analysis-context"><strong>${{ reasons: 'Why this complexity', assumptions: 'Assumptions', questions: 'Please check' }[key]}</strong><ul>${draftAnalysis[key].map((line) => `<li>${escape(line)}</li>`).join('')}</ul></div>`,
    )
    .join('');
}
function fileBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1]);
    reader.onerror = () => reject(new Error('The selected file could not be read.'));
    reader.readAsDataURL(file);
  });
}
function updateConnectionGuide() {
  $('#calendar-connection-status').textContent = !isExtension
    ? 'You are viewing a preview. Open the WAC Chrome extension to connect your calendar.'
    : !configured
      ? 'Calendar connection is not available in this build yet. Contact the WAC team, or continue planning locally.'
      : state.google.connected
        ? 'Your Google Calendar is connected. Use Refresh in WAC after moving events in Google Calendar.'
        : 'Ready to connect. Continue with Google and review the permissions it requests.';
  $('#settings-connect-button').hidden = state.google.connected;
  $('#switch-account-button').hidden = !state.google.connected || !accountChoice;
  $('#account-note').hidden = !isExtension || !configured;
  $('#account-note').textContent = accountChoice
    ? `${state.google.connected && state.google.account ? `Connected as ${state.google.account}. ` : ''}Google will ask which account to use when you connect.`
    : `WAC uses the Google account signed in to Chrome${state.google.account ? ` (${state.google.account})` : ''}. To plan with another account, open WAC in the Chrome profile for that account.`;
  $('#settings-connect-button').disabled = !isExtension || !configured;
  $('#disconnect-button').hidden = !state.google.connected;
}
function openSettings(showConnectionGuide = false) {
  const form = $('#settings-form');
  for (const [key, value] of Object.entries(state.settings))
    if (form.elements[key]) {
      if (form.elements[key].type === 'checkbox') form.elements[key].checked = value;
      else form.elements[key].value = String(value);
    }
  updateConnectionGuide();
  renderLearning();
  $('#calendar-guide').open = showConnectionGuide;
  $('#settings-error').hidden = true;
  $('#settings-dialog').showModal();
}
function confirmAction(title, description, callback, confirmLabel = 'Continue') {
  $('#confirm-title').textContent = title;
  $('#confirm-description').textContent = description;
  $('#confirm-action').textContent = confirmLabel;
  confirmCallback = callback;
  $('#confirm-dialog').showModal();
}
async function showPlan(id, button) {
  planningTaskId = id;
  proposal = null;
  const task = state.tasks.find((t) => t.id === id);
  $('#plan-title').textContent = task.title;
  $('#plan-block-length').value =
    task.blockMinutes || task.analysis?.suggestedBlockMinutes || state.settings.blockMinutes;
  $('#proposal-list').innerHTML = '';
  $('#save-plan').disabled = true;
  $('#plan-error').hidden = true;
  updateSplitControls(false);
  $('#plan-dialog').showModal();
  await refreshProposal(button);
}
// Find time: the focus length builds a plan; each block can then be edited in
// place. Changing a block's minutes keeps its start and moves only its end.
function planOptions() {
  const blockMinutes = Number($('#plan-block-length').value);
  if (!Number.isInteger(blockMinutes) || blockMinutes < 5 || blockMinutes > 240)
    throw new Error('Choose a focus-block length between 5 and 240 minutes.');
  return { blockMinutes, customDurations: [] };
}
// Options that describe the edited proposal exactly, for saving.
function proposalOptions() {
  const durations = proposal.blocks.map(blockDuration);
  return {
    blockMinutes: Math.max(Number($('#plan-block-length').value) || 5, ...durations),
    customDurations: durations,
  };
}
function updateSplitControls(invalidate = true) {
  for (const button of document.querySelectorAll('[data-minutes]'))
    button.setAttribute(
      'aria-pressed',
      Number(button.dataset.minutes) === Number($('#plan-block-length').value),
    );
  if (invalidate) {
    proposal = null;
    $('#save-plan').disabled = true;
  }
}
function renderPlanTotal() {
  const total = $('#plan-total');
  if (!proposal) {
    total.textContent = '';
    return;
  }
  const planned = proposal.blocks.reduce((n, b) => n + blockDuration(b), 0);
  const target = proposal.requestedMinutes;
  const diff = planned - target;
  total.className = Math.abs(diff) < 5 ? 'even' : diff > 0 ? 'over' : 'under';
  total.textContent = !target
    ? `${formatMinutes(planned)} planned`
    : Math.abs(diff) < 5
      ? `${formatMinutes(planned)} planned · matches your estimate`
      : `${formatMinutes(planned)} of ${formatMinutes(target)} · ${formatMinutes(Math.abs(diff))} ${diff > 0 ? 'over' : 'left'}`;
}
function renderProposal() {
  // Rows show in time order; each keeps its index in proposal.blocks.
  const editing = document.activeElement?.dataset?.planIndex;
  $('#proposal-list').innerHTML = proposal.blocks
    .map((b, index) => ({ b, index }))
    .sort((x, y) => new Date(x.b.start) - new Date(y.b.start))
    .map(
      ({ b, index }) =>
        `<div class="proposal-item"${isExtension ? ` draggable="true" title="Drag onto Google Calendar to place this block there"` : ''} data-plan-row="${index}"><div><strong>${escape(longDate(b.start))}</strong><p>${escape(timeLabel(b.start))} – ${escape(timeLabel(b.end))}</p></div><label class="block-minutes"><input type="number" min="5" max="240" step="5" value="${blockDuration(b)}" data-plan-index="${index}" aria-label="Minutes for the block on ${escape(longDate(b.start))}" /><span>min</span></label><button type="button" class="icon-button remove-plan-block" data-plan-index="${index}" aria-label="Remove the block on ${escape(longDate(b.start))}" title="Remove">×</button></div>`,
    )
    .join('');
  if (editing != null) $(`#proposal-list input[data-plan-index="${editing}"]`)?.focus();
  $('#plan-description').textContent = proposal.blocks.length
    ? `${proposal.blocks.length} block${proposal.blocks.length === 1 ? '' : 's'} · ${proposal.realCalendar ? 'fits your Google Calendar' : 'demo week'}${isExtension ? ' · shown on Google Calendar' : ''}`
    : 'No blocks yet. Choose a focus length or add one.';
  renderPlanTotal();
  $('#save-plan').disabled = !proposal.blocks.length || $('#plan-error').hidden === false;
  publishPreview();
}
// Check an edited proposal against the calendar without moving anything.
let planCheck = 0;
async function checkProposal() {
  if (!proposal?.blocks.length) return;
  const run = ++planCheck;
  $('#save-plan').disabled = true;
  try {
    await send('CHECK_PLAN', { id: proposal.taskId, blocks: proposal.blocks });
    if (run !== planCheck) return;
    $('#plan-error').hidden = true;
  } catch (error) {
    if (run !== planCheck) return;
    $('#plan-error').textContent = error.message;
    $('#plan-error').hidden = false;
  }
  $('#save-plan').disabled = !proposal.blocks.length || !$('#plan-error').hidden;
}
async function refreshProposal(button, held = null) {
  const id = planningTaskId;
  await work(
    button,
    async () => {
      const options = held
        ? { blockMinutes: Number($('#plan-block-length').value), customDurations: [held.minutes] }
        : planOptions();
      const fingerprint = JSON.stringify(options) + (held ? held.stamp : '');
      $('#save-plan').disabled = true;
      $('#plan-error').hidden = true;
      $('#plan-description').textContent = 'Finding times…';
      $('#proposal-list').classList.add('updating');
      const result = await send('PLAN', {
        id,
        options,
        ...(held ? { held: proposal.blocks } : {}),
      });
      $('#proposal-list').classList.remove('updating');
      if (
        planningTaskId !== id ||
        !$('#plan-dialog').open ||
        JSON.stringify(held ? options : planOptions()) + (held ? held.stamp : '') !== fingerprint
      )
        return;
      if (held) {
        // Keep the existing blocks and add the newly found one.
        if (!result.blocks.length) throw new Error('No open time left for another block.');
        proposal = { ...proposal, blocks: [...proposal.blocks, ...result.blocks] };
      } else proposal = { ...result, realCalendar: result.realCalendar };
      updateSplitControls(false);
      renderProposal();
      $('#plan-warning').hidden = !proposal.unplacedMinutes || Boolean(held);
      $('#plan-warning').textContent =
        `${formatMinutes(proposal.unplacedMinutes || 0)} didn't fit before the deadline. Try shorter blocks, or save what fits.`;
      if (!proposal.requestedMinutes && !proposal.blocks.length) {
        $('#plan-warning').hidden = false;
        $('#plan-warning').textContent = 'This assignment is already fully planned.';
      }
    },
    '#plan-error',
  );
  $('#proposal-list').classList.remove('updating');
}
document.addEventListener(
  'click',
  (event) => {
    if (!suppressClick) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  },
  true,
);
document.addEventListener('click', (event) => {
  const close = event.target.closest('.close-dialog');
  if (close) {
    close.closest('dialog').close();
    return;
  }
  let button = event.target.closest('[data-action]');
  // The whole assignment card opens its details; its own buttons keep their actions.
  if (!button && !event.target.closest('a, input, select, textarea')) {
    const card = event.target.closest('.task-card');
    if (card) button = card.querySelector('.task-open');
  }
  if (popover && !event.target.closest('#event-popover') && button?.dataset.action !== 'inspect')
    closePopover();
  if (!button) return;
  const { action, id } = button.dataset;
  if (action === 'inspect') {
    openPopover(button);
    return;
  }
  if (action === 'show-day') {
    week = weekStartFor(dateFromKey(button.dataset.day));
    setTab('calendar');
    renderCalendar();
    paintWorkloadNotice();
    return;
  }
  if (action === 'earlier') {
    work(button, async () => {
      await send('MOVE_EARLIER', { id: button.dataset.blockId });
      toast('Moved to an earlier open time.');
    });
    return;
  }
  if (action === 'edit') {
    closePopover();
    openTask(id);
  }
  if (action === 'plan') showPlan(id, button);
  if (action === 'effort')
    work(button, async () => {
      await send('SET_EFFORT', { id, effort: button.dataset.effort });
    });
  if (action === 'complete') {
    const task = state.tasks.find((item) => item.id === id);
    if (task && !task.completed) openActual(task);
    else
      work(button, async () => {
        await send('COMPLETE_TASK', { id });
      });
  }
  if (action === 'delete')
    confirmAction(
      'Remove this assignment?',
      'This removes the task and its unpublished work blocks from this device. Tasks with published events must have those events deleted in Google Calendar first.',
      async () => {
        await send('DELETE_TASK', { id });
      },
      'Remove assignment',
    );
});
$('#new-task').addEventListener('click', () => openTask());
$('#task-form').addEventListener('input', (event) => {
  formRevision++;
  if (draftAnalysis && ['description', 'familiarity'].includes(event.target.name)) {
    draftAnalysis = null;
    renderAnalysis();
    $('#analysis-progress').textContent =
      'Instructions changed. Analyze again, or keep your own estimate.';
  }
  updateEstimate();
});
$('#task-type').addEventListener('change', () => {
  $('#task-size').value = TYPES[$('#task-type').value].defaultSize;
  updateEstimate();
});
$('#task-form').addEventListener('submit', (event) => {
  event.preventDefault();
  work(
    event.submitter,
    async () => {
      const task = Object.fromEntries(new FormData(event.target));
      task.analysis = draftAnalysis;
      task.attachment = attachedMetadata;
      await send('SAVE_TASK', { task, id: editId });
      $('#task-dialog').close();
      toast(editId ? 'Assignment updated.' : 'A little more clarity. Assignment added.');
    },
    '#task-error',
  );
});
$('#save-plan').addEventListener('click', (event) =>
  work(
    event.currentTarget,
    async () => {
      if (!proposal) throw new Error('Update the plan before saving.');
      await send('SAVE_PLAN', {
        id: proposal.taskId,
        blocks: proposal.blocks,
        options: proposalOptions(),
      });
      const latest = [...proposal.blocks].sort((a, b) => new Date(b.start) - new Date(a.start))[0];
      if (latest) week = weekStartFor(new Date(latest.start));
      $('#plan-dialog').close();
      setTab('plan');
      toast('Work blocks saved locally. Your breathing room is protected.');
    },
    '#plan-error',
  ),
);
$('#settings-button').addEventListener('click', () => openSettings());
$('#edit-profile').addEventListener('click', () => {
  $('#settings-dialog').close();
  openProfile(false);
});
$('#profile-form').addEventListener('submit', (event) => {
  event.preventDefault();
  work(
    event.submitter,
    async () => {
      await send('SAVE_PROFILE', { profile: Object.fromEntries(new FormData(event.target)) });
      $('#profile-dialog').close();
      updateEstimate();
      toast('Your learning preferences are saved. New estimates will use them.');
    },
    '#profile-error',
  );
});
$('#skip-profile').addEventListener('click', (event) =>
  work(
    event.currentTarget,
    async () => {
      await send('SAVE_PROFILE', { profile: { ...DEFAULT_PROFILE }, skipped: true });
      $('#profile-dialog').close();
    },
    '#profile-error',
  ),
);
$('#assignment-file').addEventListener('change', async (event) => {
  const file = event.target.files?.[0];
  if (!file) return;
  const selection = Symbol();
  attachmentSelection = selection;
  formRevision++;
  analysisAbort?.abort();
  $('#analysis-error').hidden = true;
  try {
    const extension = file.name.split('.').pop()?.toLowerCase();
    const mimeType =
      extension === 'pdf'
        ? 'application/pdf'
        : extension === 'txt'
          ? 'text/plain'
          : extension === 'md'
            ? 'text/markdown'
            : null;
    if (!mimeType) throw new Error('Choose a PDF, TXT, or Markdown file.');
    if (file.size > MAX_FILE_BYTES || !file.size)
      throw new Error('Choose a non-empty file no larger than 6 MB.');
    if (mimeType !== 'application/pdf') {
      const content = await file.text();
      if (attachmentSelection !== selection) return;
      const current = $('#task-description').value;
      const combined = `${current ? `${current}\n\n` : ''}Attached instructions (${file.name}):\n${content}`;
      if (combined.length > MAX_TEXT_LENGTH)
        throw new Error(
          'This text file is too long. Paste the relevant sections, up to 60,000 characters.',
        );
      $('#task-description').value = combined;
    } else {
      const header = new Uint8Array(await file.slice(0, 5).arrayBuffer());
      if (attachmentSelection !== selection) return;
      if (String.fromCharCode(...header) !== '%PDF-')
        throw new Error('The selected file does not contain a PDF document.');
    }
    attachedFile = file;
    attachedMetadata = attachmentMetadata({ name: file.name, mimeType, size: file.size });
    draftAnalysis = null;
    renderAttachment();
    renderAnalysis();
    updateEstimate();
  } catch (error) {
    if (attachmentSelection === selection) {
      $('#analysis-error').textContent = error.message;
      $('#analysis-error').hidden = false;
      event.target.value = '';
    }
  }
});
$('#remove-attachment').addEventListener('click', () => {
  attachmentSelection = null;
  formRevision++;
  analysisAbort?.abort();
  attachedFile = null;
  attachedMetadata = null;
  draftAnalysis = null;
  $('#assignment-file').value = '';
  renderAttachment();
  renderAnalysis();
  updateEstimate();
});
$('#task-dialog').addEventListener('close', () => {
  analysisAbort?.abort();
  analysisGeneration++;
  attachmentSelection = null;
});
$('#analyze-assignment').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (button.disabled) return;
  const generation = ++analysisGeneration,
    revision = formRevision;
  const abort = new AbortController();
  analysisAbort?.abort();
  analysisAbort = abort;
  button.disabled = true;
  $('#analysis-error').hidden = true;
  $('#analysis-connect').hidden = true;
  $('#analysis-progress').textContent = aiConnection
    ? `Asking ${aiConnection.model}… this can take up to a minute.`
    : 'Analyzing your assignment…';
  try {
    const form = $('#task-form');
    if (attachedMetadata?.mimeType === 'application/pdf' && !attachedFile)
      throw new Error(
        'Reattach the PDF to include it in analysis, or remove it to analyze the text only.',
      );
    const attachment =
      attachedFile && attachedMetadata?.mimeType === 'application/pdf'
        ? { ...attachedMetadata, data: await fileBase64(attachedFile) }
        : null;
    const analyze = aiConnection
      ? (input, options) => analyzeWithConnection(input, aiConnection, options)
      : analyzeAssignment;
    const result = await analyze(
      {
        text: form.elements.description.value,
        attachment,
        profile: state.profile || DEFAULT_PROFILE,
        task: {
          title: form.elements.title.value,
          course: form.elements.course.value,
          type: form.elements.type.value,
          familiarity: form.elements.familiarity.value,
        },
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      { signal: abort.signal },
    );
    if (abort.signal.aborted || generation !== analysisGeneration || !$('#task-dialog').open)
      return;
    if (revision !== formRevision)
      throw new Error(
        'The assignment changed during analysis. Analyze again to use your updated instructions.',
      );
    const calibration = calibrationFor(state.history, result.type);
    draftAnalysis = {
      ...calibrateAnalysis(result, calibration, tightRange),
      learnedNote: calibrationNote(calibration),
    };
    form.elements.title.value = result.title;
    form.elements.type.value = result.type;
    form.elements.size.value = TYPES[result.type].defaultSize;
    form.elements.estimateMinutes.value = draftAnalysis.estimate.minutes;
    form.elements.effort.value = '';
    if (result.deadline) $('#task-due').value = localInput(result.deadline);
    renderAnalysis();
    updateEstimate();
    $('#analysis-progress').textContent =
      result.provider === 'demo'
        ? 'Demo result · no AI call made'
        : 'Draft ready. Review the details before saving.';
  } catch (error) {
    if (!abort.signal.aborted && generation === analysisGeneration) {
      $('#analysis-error').textContent = error.message;
      $('#analysis-error').hidden = false;
      $('#analysis-progress').textContent = '';
      $('#analysis-connect').hidden = false;
      $('#analysis-connect').textContent = aiConnection
        ? 'Check AI connection'
        : 'Connect an AI API';
    }
  } finally {
    if (generation === analysisGeneration) {
      button.disabled = false;
      analysisAbort = null;
      if (abort.signal.aborted) $('#analysis-progress').textContent = '';
    }
  }
});
// The focus length rebuilds the plan: presets at once, typing after a pause.
let planRefreshTimer;
function planWhenReady(delay) {
  clearTimeout(planRefreshTimer);
  updateSplitControls();
  try {
    planOptions();
  } catch {
    return; // Wait until the value is usable.
  }
  planRefreshTimer = setTimeout(() => refreshProposal(), delay);
}
$('#plan-block-length').addEventListener('input', () => planWhenReady(450));
$('#block-presets').addEventListener('click', (event) => {
  const button = event.target.closest('[data-minutes]');
  if (!button) return;
  $('#plan-block-length').value = button.dataset.minutes;
  planWhenReady(0);
});
// Editing minutes keeps the block's start time; only its end moves.
let minutesTimer;
$('#proposal-list').addEventListener('input', (event) => {
  const input = event.target.closest('input[data-plan-index]');
  if (!input || !proposal) return;
  clearTimeout(minutesTimer);
  minutesTimer = setTimeout(() => {
    const minutes = Number(input.value);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 240) {
      $('#plan-error').textContent = 'Each block must be between 5 and 240 minutes.';
      $('#plan-error').hidden = false;
      $('#save-plan').disabled = true;
      return;
    }
    const index = Number(input.dataset.planIndex);
    const block = proposal.blocks[index];
    proposal.blocks[index] = {
      ...block,
      end: new Date(Date.parse(block.start) + minutes * 60000).toISOString(),
    };
    renderProposal();
    checkProposal();
  }, 400);
});
$('#proposal-list').addEventListener('click', (event) => {
  const remove = event.target.closest('.remove-plan-block');
  if (!remove || !proposal) return;
  proposal.blocks.splice(Number(remove.dataset.planIndex), 1);
  $('#plan-error').hidden = true;
  renderProposal();
  checkProposal();
});
$('#add-plan-block').addEventListener('click', (event) => {
  if (!proposal) return;
  const minutes = Math.min(240, Math.max(5, Number($('#plan-block-length').value) || 45));
  refreshProposal(event.currentTarget, { minutes, stamp: crypto.randomUUID() });
});
// Proposed blocks are shared with the Calendar page while Find time is open, so
// they show there before saving. Either side may move one; the other follows.
const PREVIEW_KEY = 'wacPlanPreview';
let lastPreview = '';
function publishPreview() {
  if (!isExtension) return;
  if (!proposal || !$('#plan-dialog').open) {
    if (lastPreview) chrome.storage.local.remove(PREVIEW_KEY).catch(() => {});
    lastPreview = '';
    return;
  }
  const task = state.tasks.find((t) => t.id === proposal.taskId);
  const value = {
    taskId: proposal.taskId,
    title: task?.title || 'Work block',
    blocks: proposal.blocks.map(({ start, end, manual }) => ({ start, end, manual: !!manual })),
  };
  const text = JSON.stringify(value);
  if (text === lastPreview) return;
  lastPreview = text;
  chrome.storage.local.set({ [PREVIEW_KEY]: value }).catch(() => {});
}
if (isExtension)
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[PREVIEW_KEY]) return;
    const next = changes[PREVIEW_KEY].newValue;
    const text = JSON.stringify(next);
    if (!next || text === lastPreview || !proposal || next.taskId !== proposal.taskId) return;
    if (!Array.isArray(next.blocks) || next.blocks.length !== proposal.blocks.length) return;
    lastPreview = text;
    // A block was moved on the Calendar page: take its new time, keep the card.
    proposal.blocks = proposal.blocks.map((block, i) => {
      const moved = next.blocks[i];
      return moved.start === block.start && moved.end === block.end
        ? block
        : { ...block, start: moved.start, end: moved.end, manual: true };
    });
    renderProposal();
    checkProposal();
  });
// Drag a proposed card onto Google Calendar to choose its time there.
$('#proposal-list').addEventListener('dragstart', (event) => {
  const row = event.target.closest('[data-plan-row]');
  if (!row || !proposal || !event.dataTransfer || !isExtension) return;
  const index = Number(row.dataset.planRow);
  const duration = blockDuration(proposal.blocks[index]);
  const token = crypto.randomUUID();
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData(`${WORK_BLOCK_DRAG_TYPE}-${duration}`, token);
  event.dataTransfer.setData('text/plain', `${WORK_BLOCK_DRAG_TEXT}${token}`);
  const drag = { token, duration };
  calendarDrag = { drag, delivered: notifyCalendarDrag(drag, true).catch(() => {}) };
  publishPreview();
  send('BEGIN_CALENDAR_DRAG', {
    proposal: { taskId: proposal.taskId, index, minutes: duration },
    token,
  }).catch((error) => toast(error.message, true));
});
$('#plan-dialog').addEventListener('close', () => {
  planningTaskId = null;
  proposal = null;
  publishPreview();
});
$('#settings-form').addEventListener('submit', (event) => {
  event.preventDefault();
  work(
    event.submitter,
    async () => {
      const settings = Object.fromEntries(new FormData(event.target));
      settings.weekends = event.target.elements.weekends.checked;
      await send('SET_SETTINGS', { settings });
      $('#settings-dialog').close();
      toast('Your rhythm, saved.');
    },
    '#settings-error',
  );
});
$('#display-modes').addEventListener('click', (event) => {
  const button = event.target.closest('[data-mode]');
  if (!button) return;
  work(button, () => send('SET_SETTINGS', { settings: { visualMode: button.dataset.mode } }));
});
$('#tasks-tab').addEventListener('click', () => setTab('tasks'));
$('#plan-tab').addEventListener('click', () => setTab('plan'));
$('#calendar-tab').addEventListener('click', () => setTab('calendar'));
$('.tabs').addEventListener('keydown', (event) => {
  const order = ['tasks', 'plan', 'calendar'];
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const index = Math.max(0, order.indexOf(activeTab));
  setTab(
    event.key === 'Home'
      ? 'tasks'
      : event.key === 'End'
        ? 'calendar'
        : order[(index + (event.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length],
    true,
  );
});
$('#close-popover').addEventListener('click', () => closePopover());
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !popover || document.querySelector('dialog[open]')) return;
  closePopover();
});
$('#popover-edit').addEventListener('click', () => {
  const id = popover?.taskId;
  closePopover();
  if (id) openTask(id);
});
$('#popover-plan').addEventListener('click', (event) => {
  const id = popover?.taskId;
  closePopover();
  if (id) showPlan(id, event.currentTarget);
});
$('#popover-earlier').addEventListener('click', (event) => {
  const id = popover?.blockId;
  if (!id) return;
  work(event.currentTarget, async () => {
    await send('MOVE_EARLIER', { id });
    toast('Moved to an earlier open time.');
  });
});
document.addEventListener('click', (event) => {
  const nav = event.target.closest('[data-week-nav]');
  if (!nav) return;
  if (nav.dataset.weekNav === 'prev') week = addDays(week, -visibleDays());
  else if (nav.dataset.weekNav === 'next') week = addDays(week, visibleDays());
  else if (nav.dataset.weekNav === 'today') week = weekStartFor(new Date());
  else if (nav.dataset.weekNav === 'busy') {
    if (!nav.dataset.day) return;
    week = weekStartFor(dateFromKey(nav.dataset.day));
  } else return;
  renderCalendar();
  paintWorkloadNotice();
});
document.addEventListener('pointerdown', (event) => {
  const handle = event.target.closest('[data-drag-block]');
  if (!handle || event.button !== 0) return;
  drag = {
    id: handle.dataset.dragBlock,
    x: event.clientX,
    y: event.clientY,
    moved: false,
    pointerId: event.pointerId,
    handle,
  };
});
document.addEventListener('pointermove', (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 6) return;
  drag.moved = true;
  drag.handle.classList.add('is-dragging');
  const lane = laneAt(event.clientX, event.clientY);
  document.querySelectorAll('.day-lane.drop-target').forEach((node) => {
    if (node !== lane) node.classList.remove('drop-target');
  });
  lane?.classList.add('drop-target');
});
document.addEventListener('pointerup', (event) => {
  if (!drag || event.pointerId !== drag.pointerId) return;
  const info = drag;
  drag = null;
  document
    .querySelectorAll('.day-lane.drop-target')
    .forEach((node) => node.classList.remove('drop-target'));
  if (!info.moved) return;
  suppressClick = true;
  const lane = laneAt(event.clientX, event.clientY);
  info.handle.classList.remove('is-dragging');
  if (!lane) {
    toast('Drop the work block on an open time in the week.', true);
    return;
  }
  const start = startFromLane(lane, event.clientY);
  work(null, async () => {
    await send('MOVE_BLOCK', { id: info.id, start });
    if (popover?.blockId === info.id) popover = { ...popover };
    toast('Work block moved. The estimate stays the same.');
  });
});
function laneAt(x, y) {
  return [...document.elementsFromPoint(x, y)].find((node) => node.classList?.contains('day-lane'));
}
function startFromLane(lane, clientY) {
  const rect = lane.getBoundingClientRect();
  const snapped = Math.round((8 * 60 + ((clientY - rect.top) / 52) * 60) / 15) * 15;
  const [year, month, day] = lane.dataset.day.split('-').map(Number);
  const date = new Date(year, month - 1, day, 0, 0, 0, 0);
  date.setMinutes(snapped);
  return date.toISOString();
}
function closePopover() {
  popover = null;
  $('#event-popover').hidden = true;
}
function openPopover(button) {
  const task = state.tasks.find((item) => item.id === button.dataset.id);
  if (!task) return;
  popover = { taskId: task.id, blockId: button.dataset.blockId || null };
  renderPopover(button);
  $('#close-popover')?.focus();
}
function renderPopover(anchor) {
  if (!popover) return;
  const task = state.tasks.find((item) => item.id === popover.taskId);
  const node = $('#event-popover');
  if (!task) {
    closePopover();
    return;
  }
  const block = state.blocks.find((item) => item.id === popover.blockId);
  $('#popover-course').textContent = task.course;
  $('#popover-title').textContent = task.title;
  const badge =
    state.settings.visualMode === 'off'
      ? ''
      : `${tierTag(task.effort)} ${tierLabel(task.effort)} · `;
  $('#popover-estimate').textContent = `${badge}Estimate ${formatMinutes(task.estimateMinutes)}`;
  const reminders = Number.isInteger(task.reminderCount)
    ? `${task.reminderCount} reminder${task.reminderCount === 1 ? '' : 's'} per block`
    : `Reminders follow your default (${state.settings.reminderCount})`;
  $('#popover-meta').textContent = [
    `Due ${longDate(task.due)} ${timeLabel(task.due)}`,
    task.pointsPossible != null ? `${task.pointsPossible} points` : '',
    submissionLabel(task.submissionTypes?.[0]),
    reminders,
  ]
    .filter(Boolean)
    .join(' · ');
  $('#popover-effort').innerHTML = ['low', 'medium', 'high']
    .map(
      (tier) =>
        `<button type="button" data-action="effort" data-id="${task.id}" data-effort="${tier}" aria-label="${tier} effort: ${escape(task.title)}" aria-pressed="${task.effort === tier}">${tierTag(tier)} ${tierLabel(tier)}</button>`,
    )
    .join('');
  $('#popover-hint').textContent = block
    ? block.googleEventId
      ? 'This block is on Google Calendar. Move it there, then refresh.'
      : `Work block ${timeLabel(block.start)}–${timeLabel(block.end)}. Drag it to an earlier open slot.`
    : 'This changes the effort label only. The hours stay the same.';
  const planned = plannedMinutes(task.id, state.blocks);
  $('#popover-plan').hidden = task.completed || planned >= task.estimateMinutes;
  $('#popover-earlier').hidden = !block || Boolean(block.googleEventId);
  node.hidden = false;
  const visible = (selector) => {
    const nodes = [...document.querySelectorAll(selector)].filter(
      (item) => item.getClientRects().length,
    );
    if (activeTab === 'calendar') {
      const inPanel = nodes.find((item) => item.closest('#calendar-panel'));
      if (inPanel) return inPanel;
    }
    return nodes.find((item) => item.closest('.calendar-pane')) || nodes[0];
  };
  const target =
    anchor ||
    (popover.blockId
      ? visible(`.calendar-event[data-block-id="${CSS.escape(popover.blockId)}"]`)
      : null) ||
    visible(`[data-action="inspect"][data-id="${CSS.escape(task.id)}"]`);
  const margin = 8;
  const width = Math.min(320, window.innerWidth - margin * 2);
  node.style.width = `${width}px`;
  const rect = target?.getBoundingClientRect();
  let left = rect ? rect.left : (window.innerWidth - width) / 2;
  let top = rect ? rect.bottom + margin : 72;
  if (left + width > window.innerWidth - margin) left = window.innerWidth - width - margin;
  node.style.left = `${Math.max(margin, left)}px`;
  node.style.top = `${Math.max(margin, top)}px`;
  const box = node.getBoundingClientRect();
  if (box.bottom > window.innerHeight - margin) {
    const flipped = (rect?.top || box.top) - box.height - margin;
    node.style.top = `${Math.max(margin, flipped)}px`;
  }
}
$('#demo-button').addEventListener('click', () =>
  confirmAction(
    'Reload example assignments?',
    'Unpublished example assignments and their local plans will be replaced. Your own assignments and all published work blocks are kept.',
    async () => {
      await send('RESET_DEMO');
      week = weekStartFor(new Date());
      toast('Example assignments refreshed.');
    },
    'Reload examples',
  ),
);
$('#confirm-action').addEventListener('click', (event) =>
  work(event.currentTarget, async () => {
    await confirmCallback?.();
    $('#confirm-dialog').close();
  }),
);
$('#plan-list').addEventListener('click', (event) => {
  if (!event.target.closest('#clear-local-plans')) {
    const card = event.target.closest('[data-calendar-block-id]');
    if (!card || event.target.closest('a, button:not(.plan-focus)')) return;
    const block = state.blocks.find((item) => item.id === card.dataset.calendarBlockId);
    if (!block) return;
    const task = state.tasks.find((item) => item.id === block.taskId);
    work(card.querySelector('.plan-focus'), () =>
      showGoogleCalendarBlock({
        start: block.start,
        end: block.end,
        title: task?.title || 'Work block',
      }),
    );
    return;
  }
  confirmAction(
    'Clear unpublished work blocks?',
    'Published events stay on Google Calendar. Your assignment estimates stay here.',
    async () => {
      for (const task of state.tasks) await send('CLEAR_PLAN', { id: task.id });
      toast('Unpublished blocks cleared.');
    },
    'Clear blocks',
  );
});
$('#plan-list').addEventListener('dragstart', (event) => {
  const card = event.target.closest('[data-calendar-block-id][draggable="true"]');
  if (!card || !event.dataTransfer) return;
  const block = state.blocks.find((item) => item.id === card.dataset.calendarBlockId);
  if (!block) return;
  const token = crypto.randomUUID();
  const duration = blockDuration(block);
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData(`${WORK_BLOCK_DRAG_TYPE}-${duration}`, token);
  // A native drag can expose only standard formats when Chrome hands it to the main tab.
  event.dataTransfer.setData('text/plain', `${WORK_BLOCK_DRAG_TEXT}${token}`);
  const drag = { token, duration };
  calendarDrag = { drag, delivered: notifyCalendarDrag(drag, true).catch(() => {}) };
  send('BEGIN_CALENDAR_DRAG', { id: block.id, token }).catch((error) => toast(error.message, true));
});
document.addEventListener('dragend', () => {
  if (!calendarDrag) return;
  const { drag, delivered } = calendarDrag;
  calendarDrag = null;
  delivered.then(() => notifyCalendarDrag(drag, false)).catch(() => {});
});
function renderAiConnection() {
  const connected = Boolean(aiConnection);
  const label = connected ? AI_PRESETS[aiConnection.preset]?.label || 'AI API' : '';
  $('#ai-connect-label').textContent = connected ? 'Manage' : 'Connect';
  $('#ai-connect-button').setAttribute(
    'aria-label',
    connected ? 'Manage AI connection' : 'Connect AI API',
  );
  $('#ai-description').textContent = connected
    ? `${label} · ${aiConnection.model}`
    : 'Optional · TAMU AI Chat or any OpenAI-compatible API';
  document.querySelector('.ai-card').classList.toggle('connected', connected);
  $('#settings-ai-status').textContent = connected ? `${label} connected` : 'not connected';
  renderAnalyzeAction();
}
function renderAnalyzeAction() {
  $('#analyze-label').textContent = aiConnection
    ? `Analyze with ${AI_PRESETS[aiConnection.preset]?.label || 'AI'}`
    : 'Analyze assignment';
  $('#analysis-note').textContent = aiConnection
    ? `Analysis sends your instructions, any attached PDF, and your learning profile to ${new URL(aiConnection.baseUrl).host} (${aiConnection.model}). Review its suggestions before saving.`
    : 'Analysis sends your instructions, any attached PDF, and your learning profile to the analysis service. Review its suggestions before saving.';
  $('#analysis-connect').hidden = true;
}
// A real <select> works reliably in the side panel; a datalist filters itself
// down to the typed text and its popup does not always open there.
const OTHER_MODEL = '__other__';
function modelFamily(id) {
  const name = id.toLowerCase();
  if (/claude|opus|sonnet|haiku/.test(name)) return 'Claude';
  if (/gpt|o\d|openai/.test(name)) return 'OpenAI';
  if (/gemini|gemma/.test(name)) return 'Gemini';
  if (/llama|meta/.test(name)) return 'Llama';
  return 'Other models';
}
function showModelChoices(models) {
  const select = $('#ai-model-select');
  const input = $('#ai-model');
  if (!models.length) {
    select.hidden = true;
    select.innerHTML = '';
    input.hidden = false;
    return;
  }
  const groups = new Map();
  for (const id of models) {
    const family = modelFamily(id);
    if (!groups.has(family)) groups.set(family, []);
    groups.get(family).push(id);
  }
  select.innerHTML =
    [...groups]
      .map(
        ([family, ids]) =>
          `<optgroup label="${escape(family)}">${ids.map((id) => `<option value="${escape(id)}">${escape(id)}</option>`).join('')}</optgroup>`,
      )
      .join('') + `<option value="${OTHER_MODEL}">Other (type a model name)…</option>`;
  const current = input.value;
  select.value = models.includes(current) ? current : models[0];
  input.value = select.value;
  select.hidden = false;
  input.hidden = true;
}
$('#ai-model-select').addEventListener('change', (event) => {
  const other = event.target.value === OTHER_MODEL;
  $('#ai-model').hidden = !other;
  if (other) {
    $('#ai-model').value = '';
    $('#ai-model').focus();
  } else $('#ai-model').value = event.target.value;
});
function applyAiPreset(preset, keepUrl = false) {
  const info = AI_PRESETS[preset] || AI_PRESETS.custom;
  if (!keepUrl) $('#ai-base-url').value = info.baseUrl;
  $('#ai-key-help').textContent = info.keyHelp;
  $('#ai-info-link').hidden = !info.infoUrl;
  if (info.infoUrl) $('#ai-info-link').href = info.infoUrl;
}
function openAiDialog() {
  const current = aiConnection || DEFAULT_AI_CONNECTION;
  const form = $('#ai-form');
  form.reset();
  form.elements.preset.value = current.preset;
  applyAiPreset(current.preset);
  $('#ai-base-url').value = current.baseUrl;
  $('#ai-api-key').value = current.apiKey;
  $('#ai-api-key').type = 'password';
  $('#ai-toggle-key').textContent = 'Show';
  $('#ai-toggle-key').setAttribute('aria-pressed', 'false');
  $('#ai-model').value = current.model;
  showModelChoices([]);
  $('#ai-test-status').textContent = aiConnection
    ? `Connected with key ${maskKey(aiConnection.apiKey)}.`
    : '';
  $('#ai-error').hidden = true;
  $('#ai-disconnect').hidden = !aiConnection;
  aiTestGeneration++;
  $('#ai-dialog').showModal();
}
// Extension pages need host access to call an API that does not send CORS
// headers. Ask only for the one origin the user entered, at connect time.
async function ensureAiHostAccess(baseUrl) {
  if (!isExtension || !chrome.permissions) return;
  const origins = [`${new URL(baseUrl).origin}/*`];
  if (await chrome.permissions.contains({ origins })) return;
  if (!(await chrome.permissions.request({ origins })))
    throw new Error('WAC needs permission to contact this AI service. Try again and choose Allow.');
}
function aiFormValue() {
  const form = $('#ai-form');
  return {
    preset: form.elements.preset.value,
    baseUrl: form.elements.baseUrl.value,
    apiKey: form.elements.apiKey.value,
    model: form.elements.model.value,
  };
}
$('#ai-connect-button').addEventListener('click', openAiDialog);
$('#settings-ai-button').addEventListener('click', () => {
  $('#settings-dialog').close();
  openAiDialog();
});
$('#analysis-connect').addEventListener('click', openAiDialog);
$('#ai-preset').addEventListener('change', (event) => {
  applyAiPreset(event.target.value);
  $('#ai-model').value = '';
  showModelChoices([]);
  $('#ai-test-status').textContent = '';
});
$('#ai-toggle-key').addEventListener('click', (event) => {
  const show = $('#ai-api-key').type === 'password';
  $('#ai-api-key').type = show ? 'text' : 'password';
  event.currentTarget.textContent = show ? 'Hide' : 'Show';
  event.currentTarget.setAttribute('aria-pressed', String(show));
});
$('#ai-test').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const generation = ++aiTestGeneration;
  button.disabled = true;
  $('#ai-error').hidden = true;
  $('#ai-test-status').textContent = 'Checking your key…';
  try {
    const value = aiFormValue();
    await ensureAiHostAccess(normalizeBaseUrl(value.baseUrl));
    const models = await listModels(value);
    if (generation !== aiTestGeneration) return;
    if (!models.includes($('#ai-model').value)) $('#ai-model').value = models[0];
    showModelChoices(models);
    $('#ai-test-status').textContent =
      `Key works. ${models.length} model${models.length === 1 ? '' : 's'} available.`;
  } catch (error) {
    if (generation !== aiTestGeneration) return;
    $('#ai-test-status').textContent = '';
    $('#ai-error').textContent = error.message;
    $('#ai-error').hidden = false;
  } finally {
    button.disabled = false;
  }
});
$('#ai-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = $('#ai-save');
  button.disabled = true;
  $('#ai-error').hidden = true;
  try {
    const value = aiFormValue();
    await ensureAiHostAccess(normalizeBaseUrl(value.baseUrl));
    aiConnection = await saveConnection(value);
    $('#ai-dialog').close();
    renderAiConnection();
    toast(`AI connected. Analyze assignment now uses ${aiConnection.model}.`);
  } catch (error) {
    $('#ai-error').textContent = error.message;
    $('#ai-error').hidden = false;
  } finally {
    button.disabled = false;
  }
});
$('#ai-disconnect').addEventListener('click', async () => {
  await clearConnection();
  aiConnection = null;
  $('#ai-dialog').close();
  renderAiConnection();
  toast('AI disconnected. Your saved estimates are kept.');
});
let actualTaskId = null;
function setActual(minutes) {
  $('#actual-hours').value = Math.floor(minutes / 60);
  $('#actual-minutes').value = minutes % 60;
}
function openActual(task) {
  actualTaskId = task.id;
  $('#actual-task').textContent =
    `${task.title} · estimated ${formatMinutes(task.estimateMinutes)}`;
  setActual(task.estimateMinutes);
  const presets = [0.75, 1, 1.25, 1.5].map((n) =>
    Math.max(15, Math.round((task.estimateMinutes * n) / 15) * 15),
  );
  $('#actual-presets').innerHTML = [...new Set(presets)]
    .map(
      (m) =>
        `<button type="button" class="small-button" data-actual="${m}">${formatMinutes(m)}</button>`,
    )
    .join('');
  $('#actual-error').hidden = true;
  $('#actual-dialog').showModal();
  $('#actual-hours').select();
}
$('#actual-presets').addEventListener('click', (event) => {
  const preset = event.target.closest('[data-actual]');
  if (preset) setActual(Number(preset.dataset.actual));
});
function completeWithActual(actualMinutes, button) {
  const id = actualTaskId;
  work(
    button,
    async () => {
      const latest = await send('COMPLETE_TASK', {
        id,
        ...(actualMinutes == null ? {} : { actualMinutes }),
      });
      $('#actual-dialog').close();
      const task = latest.tasks.find((item) => item.id === id);
      if (actualMinutes == null || !task) {
        toast('Marked complete.');
        return;
      }
      const note = calibrationNote(calibrationFor(latest.history, task.type));
      toast(
        note
          ? `Done. Next ${task.type} estimates: ${note.charAt(0).toLowerCase()}${note.slice(1)}`
          : 'Done. Your estimate was right on.',
      );
    },
    '#actual-error',
  );
}
$('#actual-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const minutes =
    Number($('#actual-hours').value || 0) * 60 + Number($('#actual-minutes').value || 0);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 2880) {
    $('#actual-error').textContent = 'Enter between 5 minutes and 48 hours.';
    $('#actual-error').hidden = false;
    return;
  }
  completeWithActual(minutes, event.submitter);
});
$('#actual-skip').addEventListener('click', (event) =>
  completeWithActual(null, event.currentTarget),
);
function renderLearning() {
  const history = state.history || [];
  const learned = learnFactors(history);
  const types = Object.entries(learned.byType)
    .map(([type, item]) => `${type} ×${item.factor.toFixed(2)} (${item.count})`)
    .join(' · ');
  $('#learning-status').textContent = history.length
    ? `${history.length} finished assignment${history.length === 1 ? '' : 's'} recorded: ${types}. New estimates use these factors.`
    : 'When you finish an assignment, tell WAC how long it took. Estimates adjust from the next one on.';
  $('#clear-history').hidden = !history.length;
}
$('#clear-history').addEventListener('click', () => {
  $('#settings-dialog').close();
  confirmAction(
    'Clear time history?',
    'New estimates go back to the defaults. Your assignments are not changed.',
    async () => {
      await send('CLEAR_HISTORY');
      toast('Time history cleared.');
    },
    'Clear history',
  );
});
function connectCalendar(event, fromSettings = false) {
  if (!isExtension || !configured) {
    openSettings(true);
    return;
  }
  work(
    event.currentTarget,
    async () => {
      await send('CONNECT', { selectAccount: true });
      if (fromSettings) $('#settings-dialog').close();
      await announceConnection();
    },
    fromSettings ? '#settings-error' : undefined,
  );
}
async function announceConnection() {
  const { state: latest } = await send('GET_STATE');
  const { account, movedBlocks, previousAccount } = latest.google;
  toast(
    movedBlocks
      ? `Connected as ${account}. ${movedBlocks} work block${movedBlocks === 1 ? '' : 's'} from ${previousAccount} ${movedBlocks === 1 ? 'is' : 'are'} back in your plan. Publish to add them here.`
      : account
        ? `Connected as ${account}. Work blocks will go to this calendar.`
        : 'Connected. Future plans will use your primary Google Calendar.',
  );
}
$('#switch-account-button').addEventListener('click', (event) =>
  work(
    event.currentTarget,
    async () => {
      await send('CONNECT', { selectAccount: true });
      $('#settings-dialog').close();
      await announceConnection();
    },
    '#settings-error',
  ),
);
$('#connect-button').addEventListener('click', (event) => connectCalendar(event));
$('#settings-connect-button').addEventListener('click', (event) => connectCalendar(event, true));
$('#disconnect-button').addEventListener('click', (event) =>
  work(
    event.currentTarget,
    async () => {
      await send('DISCONNECT');
      $('#settings-dialog').close();
      toast('Disconnected. Published events remain on your calendar.');
    },
    '#settings-error',
  ),
);
$('#refresh-button').addEventListener('click', (event) =>
  work(event.currentTarget, async () => {
    await send('REFRESH_CALENDAR');
    toast('Calendar changes refreshed.');
  }),
);
$('#publish-button').addEventListener('click', () => {
  const pending = state.blocks.filter((b) => !b.googleEventId);
  publishingIds = pending.map((b) => b.id);
  $('#publish-list').innerHTML = pending
    .map(
      (b) =>
        `<div class="proposal-item"><div><strong>${escape(state.tasks.find((t) => t.id === b.taskId)?.title)}</strong><p>${escape(longDate(b.start))} · ${escape(timeLabel(b.start))}–${escape(timeLabel(b.end))}</p></div><span>${formatMinutes(blockDuration(b))}</span></div>`,
    )
    .join('');
  $('#publish-account').textContent = state.google.account
    ? `They will be added to the primary calendar of ${state.google.account}.`
    : '';
  $('#confirm-publish').textContent =
    `Publish ${pending.length} work block${pending.length === 1 ? '' : 's'}`;
  $('#publish-error').hidden = true;
  $('#publish-dialog').showModal();
});
$('#confirm-publish').addEventListener('click', (event) =>
  work(
    event.currentTarget,
    async () => {
      await send('PUBLISH', { ids: publishingIds });
      $('#publish-dialog').close();
      toast(
        state.google.account
          ? `Added to ${state.google.account}'s Google Calendar. Viewing another account? Use ↗ to open this one.`
          : 'Your work blocks are now on Google Calendar.',
      );
    },
    '#publish-error',
  ),
);
$('#expand-button').addEventListener('click', (event) => {
  if (isExtension)
    work(event.currentTarget, () => openGoogleCalendar(undefined, state.google.account));
  else window.open(GOOGLE_CALENDAR_URL, '_blank', 'noopener');
});
for (const dialog of document.querySelectorAll('dialog'))
  dialog.addEventListener('click', (event) => {
    if (event.target !== dialog) return;
    const box = dialog.getBoundingClientRect();
    if (
      event.clientX < box.left ||
      event.clientX > box.right ||
      event.clientY < box.top ||
      event.clientY > box.bottom
    )
      dialog.close();
  });
for (let hour = 0; hour <= 23; hour++) {
  const label = `${hour % 12 || 12}:00 ${hour < 12 ? 'AM' : 'PM'}`;
  $('#work-start').add(new Option(label, hour));
  $('#work-end').add(new Option(label, hour));
}
narrowCalendar.addEventListener('change', () => {
  week = weekStartFor(week);
  if (state) renderCalendar();
});
subscribe(() => {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => refresh().catch((error) => toast(error.message, true)), 80);
});
aiConnection = await loadConnection().catch(() => null);
await refresh()
  .then(() => {
    if (!state.profile?.onboardingComplete) openProfile(true);
  })
  .catch((error) => {
    toast(`WAC could not start: ${error.message}`, true);
  });
