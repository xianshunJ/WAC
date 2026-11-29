(() => {
  // Each extension context gets its own isolated world; run once per world.
  if (window.__wacCalendarDrop) return;
  window.__wacCalendarDrop = true;
  // A reloaded extension leaves this copy orphaned. A fresh copy is injected,
  // so an orphaned copy must stay out of the way.
  const alive = () => Boolean(globalThis.chrome?.runtime?.id);
  const dragType = /^application\/x-wac-work-block-(\d{1,4})$/;
  const dragText = /^wac-work-block:([a-f\d-]{36})$/i;
  const columnSelector = '[role="gridcell"][data-column-index][data-datekey]';
  const minute = 60000;
  const timeLabel = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'UTC',
  });
  const browserCity = Intl.DateTimeFormat()
    .resolvedOptions()
    .timeZone.split('/')
    .pop()
    .replaceAll('_', ' ');
  let hover;
  let preview;
  let previewTimer;
  let status;
  let statusTimer;
  let activeDrag;

  function columnDay(column) {
    const key = Number(column.dataset.datekey);
    // The week grid packs year since 1970, one-based month, and day into its date key.
    const date = new Date(Date.UTC(1970 + (key >> 9), ((key >> 5) & 15) - 1, key & 31));
    return key ===
      (((date.getUTCFullYear() - 1970) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate())
      ? date
      : null;
  }

  function calendarGrid(column) {
    if (!column?.querySelector('[id^="tsc-"]')) return null;
    return column.closest('[data-start-date-key][data-end-date-key]');
  }

  function calendarClock(grid) {
    const root = grid.closest('[role="grid"]');
    const labels = root?.querySelectorAll('[data-text^="(GMT"], [data-text^="(UTC"]');
    if (!labels) return null;
    // Google places the primary time zone next to the day columns, after any secondary zone.
    const label = [...labels].filter((item) => item.getBoundingClientRect().width > 0).at(-1);
    const text = label?.dataset.text || '';
    const match = text.match(/^\((?:GMT|UTC)(?:([+\-−])(\d{1,2})(?::(\d\d))?)?\)/);
    if (!match) return null;
    const [, sign, hours = '0', minutes = '0'] = match;
    return {
      offset: (sign === '+' ? 1 : -1) * (Number(hours) * 60 + Number(minutes)),
      browserZone: text.endsWith(` - ${browserCity}`) || text.endsWith(`) ${browserCity}`),
    };
  }

  function slotAt(event) {
    const column = event.target.closest?.(columnSelector);
    const grid = calendarGrid(column);
    const day = grid && columnDay(column);
    const clock = day && calendarClock(grid);
    if (!clock) return null;
    const bounds = column.getBoundingClientRect();
    const minutes = Math.floor(((event.clientY - bounds.top) * 96) / bounds.height) * 15;
    if (!Number.isFinite(minutes) || minutes < 0 || minutes >= 1440) return null;
    const wall = new Date(day.getTime() + minutes * minute);
    let offset = clock.offset;
    if (clock.browserZone) {
      const local = new Date(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), 0, minutes);
      if (local.getHours() * 60 + local.getMinutes() !== minutes) return null;
      offset = -local.getTimezoneOffset();
    }
    return { column, grid, minutes, wall, start: new Date(wall.getTime() - offset * minute) };
  }

  function position(marker, slot, duration) {
    const column = slot.column.getBoundingClientRect();
    const grid = slot.grid.getBoundingClientRect();
    const start = column.top + (slot.minutes * column.height) / 1440;
    const end = start + (Math.min(duration, 1440 - slot.minutes) * column.height) / 1440;
    const top = Math.max(start, grid.top, 0);
    const bottom = Math.min(end, grid.bottom, innerHeight);
    marker.hidden = bottom <= top || !slot.column.isConnected;
    if (marker.hidden) return;
    marker.style.left = `${column.left + 2}px`;
    marker.style.width = `${column.width - 4}px`;
    marker.style.top = `${top}px`;
    marker.style.height = `${bottom - top}px`;
  }

  function addMarker(className) {
    const marker = document.createElement('div');
    marker.className = `wac-calendar-marker ${className}`;
    marker.setAttribute('aria-hidden', 'true');
    document.body.append(marker);
    return marker;
  }

  function clearHover() {
    hover?.remove();
    hover = null;
  }

  function announce(text, error = false) {
    clearTimeout(statusTimer);
    if (!status) {
      status = document.createElement('div');
      status.id = 'wac-calendar-status';
      status.setAttribute('role', 'status');
      document.body.append(status);
    }
    status.classList.toggle('wac-calendar-error', error);
    status.textContent = text;
    statusTimer = setTimeout(
      () => {
        status.remove();
        status = null;
      },
      error ? 7500 : 4500,
    );
  }

  // Where a block sits in the visible week grid, or just its day when not shown.
  function slotFor(block) {
    const columns = [...document.querySelectorAll(columnSelector)].filter(calendarGrid);
    const first = columns.find((column) => column.getBoundingClientRect().width > 0);
    const grid = calendarGrid(first);
    const clock = grid && calendarClock(grid);
    const start = new Date(block.start);
    const duration = (Date.parse(block.end) - start.getTime()) / minute;
    if (!Number.isFinite(start.getTime()) || duration <= 0 || !Number.isFinite(duration)) return {};
    const offset = clock && !clock.browserZone ? clock.offset : -start.getTimezoneOffset();
    const wall = new Date(start.getTime() + offset * minute);
    const year = wall.getUTCFullYear();
    const month = wall.getUTCMonth() + 1;
    const date = wall.getUTCDate();
    const day = `${year}/${month}/${date}`;
    const dateKey = ((year - 1970) << 9) | (month << 5) | date;
    const column =
      clock &&
      columns.find(
        (item) =>
          item.dataset.datekey === String(dateKey) &&
          calendarGrid(item) === grid &&
          item.getBoundingClientRect().width > 0,
      );
    if (!column) return { visible: false, day };

    const minutes = wall.getUTCHours() * 60 + wall.getUTCMinutes();
    return { column, grid, minutes, wall, duration, day };
  }

  function showBlock(block, scroll) {
    const place = slotFor(block);
    if (!place.column) return place.day ? { visible: false, day: place.day } : {};
    const { column, grid, minutes, wall, duration, day } = place;
    if (scroll) {
      const bounds = column.getBoundingClientRect();
      const clip = grid.getBoundingClientRect();
      const y = bounds.top + (minutes * bounds.height) / 1440;
      if (y < clip.top || y > clip.bottom - 48) {
        for (
          let parent = column.parentElement;
          parent && parent !== grid;
          parent = parent.parentElement
        ) {
          if (parent.scrollHeight <= parent.clientHeight) continue;
          if (!/^(auto|scroll)$/.test(getComputedStyle(parent).overflowY)) continue;
          parent.scrollTop += y - clip.top - clip.height * 0.25;
          break;
        }
      }
    }
    clearTimeout(previewTimer);
    const marker = preview?.marker || addMarker('wac-calendar-preview');
    const slot = { column, grid, minutes };
    const label = `${timeLabel.format(wall)} · ${block.title || 'Work block'}`;
    marker.textContent = label;
    position(marker, slot, duration);
    preview = { marker, slot, duration };
    previewTimer = setTimeout(() => {
      marker.remove();
      preview = null;
    }, 7000);
    if (scroll) announce(label);
    return { visible: true, day };
  }

  window.addEventListener(
    'scroll',
    () => {
      clearHover();
      if (preview) position(preview.marker, preview.slot, preview.duration);
      scheduleLocal();
    },
    true,
  );
  window.addEventListener('resize', () => {
    clearHover();
    if (preview) position(preview.marker, preview.slot, preview.duration);
    scheduleLocal();
  });

  function workBlockDrag(event, dropping = false) {
    if (!event.isTrusted || !alive()) return null;
    const transfer = event.dataTransfer;
    if (!transfer) return null;
    const type = transfer.types.find((value) => dragType.test(value));
    if (type && !dropping) return { duration: Number(type.match(dragType)[1]) };
    const customToken = type && transfer.getData(type);
    if (customToken) return { token: customToken };
    if (!transfer.types.includes('text/plain')) return null;
    if (dropping) {
      const token = transfer.getData('text/plain').match(dragText)?.[1];
      return token ? { token } : null;
    }
    return activeDrag?.expires > Date.now() ? activeDrag : null;
  }

  document.addEventListener(
    'dragover',
    (event) => {
      const drag = workBlockDrag(event);
      if (!drag) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      const slot = slotAt(event);
      if (!slot) {
        clearHover();
        return;
      }
      const { duration } = drag;
      hover ||= addMarker('wac-calendar-hover');
      hover.textContent = `${timeLabel.format(slot.wall)} – ${timeLabel.format(slot.wall.getTime() + duration * minute)}`;
      position(hover, slot, duration);
    },
    true,
  );

  document.addEventListener(
    'dragleave',
    (event) => {
      if (!event.relatedTarget && !event.target.parentElement?.matches(columnSelector))
        clearHover();
    },
    true,
  );
  document.addEventListener(
    'drop',
    async (event) => {
      const drag = workBlockDrag(event, true);
      if (!drag) return;
      event.preventDefault();
      event.stopPropagation();
      clearHover();
      const slot = slotAt(event);
      if (!slot) {
        announce('Drop the work block on a time in Google Calendar’s week view.', true);
        return;
      }
      announce(`Checking ${timeLabel.format(slot.wall)}…`);
      try {
        const reply = await chrome.runtime.sendMessage({
          type: 'DROP_CALENDAR_BLOCK',
          token: drag.token,
          start: slot.start.toISOString(),
        });
        if (!reply?.ok) throw new Error(reply?.error || 'The work block could not be moved.');
        await loadLocal();
        announce(
          reply.data?.proposed
            ? `Proposed block moved to ${timeLabel.format(slot.wall)}. Save in WAC when ready.`
            : `Local plan moved to ${timeLabel.format(slot.wall)}. Publish from WAC when ready.`,
        );
      } catch (error) {
        announce(
          /context invalidated|receiving end does not exist/i.test(error.message)
            ? 'WAC was just updated. Refresh this Google Calendar tab, then drag the block again.'
            : error.message,
          true,
        );
      }
    },
    true,
  );

  // Unpublished WAC blocks stay drawn on the week until they are published, so
  // several can be arranged side by side.
  let localBlocks = [];
  const localMarkers = new Map();
  let localFrame = null;
  const nextFrame = globalThis.requestAnimationFrame || ((fn) => setTimeout(fn, 16));
  function renderLocal() {
    localFrame = null;
    if (!alive()) {
      for (const marker of localMarkers.values()) marker.remove();
      localMarkers.clear();
      return;
    }
    const shown = new Set();
    for (const block of localBlocks) {
      const place = slotFor(block);
      if (!place.column) continue;
      let marker = localMarkers.get(block.id);
      if (!marker) {
        marker = addMarker(
          block.proposed ? 'wac-calendar-local wac-calendar-proposal' : 'wac-calendar-local',
        );
        localMarkers.set(block.id, marker);
      }
      const label = `${timeLabel.format(place.wall)} · ${block.title} · ${block.proposed ? 'proposed' : 'local plan'}`;
      if (marker.textContent !== label) marker.textContent = label;
      position(marker, place, place.duration);
      shown.add(block.id);
    }
    for (const [id, marker] of localMarkers)
      if (!shown.has(id)) {
        marker.remove();
        localMarkers.delete(id);
      }
  }
  function scheduleLocal() {
    if (localFrame == null) localFrame = nextFrame(renderLocal);
  }
  // Blocks proposed in WAC's open Find time dialog, not saved yet.
  async function readPreview() {
    const { wacPlanPreview: preview } = (await chrome.storage?.local?.get('wacPlanPreview')) || {};
    return preview?.blocks?.length ? preview : null;
  }
  async function loadLocal() {
    if (!alive()) return scheduleLocal();
    let saved = [];
    let preview = null;
    try {
      const reply = await chrome.runtime.sendMessage({ type: 'GET_CONTENT_STATE' });
      if (reply?.ok) saved = reply.data.localBlocks || [];
      preview = await readPreview();
    } catch {
      saved = [];
    }
    localBlocks = [
      ...saved,
      ...(preview?.blocks || []).map((block, index) => ({
        ...block,
        id: `proposed-${index}`,
        index,
        title: preview.title,
        proposed: true,
      })),
    ];
    scheduleLocal();
  }
  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && (changes.wacState || 'wacPlanPreview' in changes)) loadLocal();
  });

  // Drag a local plan marker to another time on the Calendar page.
  let markerDrag = null;
  function columnAt(x, y) {
    for (const node of document.elementsFromPoint?.(x, y) || []) {
      if (node.classList?.contains('wac-calendar-marker')) continue;
      const column = node.closest?.(columnSelector);
      if (column) return column;
    }
    return null;
  }
  document.addEventListener(
    'pointerdown',
    (event) => {
      const marker = event.target.closest?.('.wac-calendar-local');
      if (!marker || event.button !== 0 || !alive()) return;
      const id = [...localMarkers].find(([, item]) => item === marker)?.[0];
      const block = localBlocks.find((item) => item.id === id);
      if (!block) return;
      event.preventDefault();
      event.stopPropagation();
      markerDrag = {
        block,
        marker,
        startX: event.clientX,
        startY: event.clientY,
        grabOffset: event.clientY - marker.getBoundingClientRect().top,
        duration: (Date.parse(block.end) - Date.parse(block.start)) / minute,
        slot: null,
        moved: false,
      };
      marker.setPointerCapture?.(event.pointerId);
    },
    true,
  );
  document.addEventListener(
    'pointermove',
    (event) => {
      if (!markerDrag) return;
      event.preventDefault();
      if (
        !markerDrag.moved &&
        Math.hypot(event.clientX - markerDrag.startX, event.clientY - markerDrag.startY) < 4
      )
        return;
      markerDrag.moved = true;
      markerDrag.marker.classList.add('wac-calendar-dragging');
      const column = columnAt(event.clientX, event.clientY);
      const slot =
        column && slotAt({ target: column, clientY: event.clientY - markerDrag.grabOffset });
      markerDrag.slot = slot;
      if (!slot) {
        clearHover();
        return;
      }
      hover ||= addMarker('wac-calendar-hover');
      hover.textContent = `${timeLabel.format(slot.wall)} – ${timeLabel.format(slot.wall.getTime() + markerDrag.duration * minute)}`;
      position(hover, slot, markerDrag.duration);
    },
    true,
  );
  async function finishMarkerDrag(cancelled) {
    const drag = markerDrag;
    markerDrag = null;
    if (!drag) return;
    drag.marker.classList.remove('wac-calendar-dragging');
    clearHover();
    if (cancelled || !drag.moved) return;
    if (!drag.slot) {
      announce('Drop the work block on a time in Google Calendar’s week view.', true);
      return;
    }
    try {
      if (drag.block.proposed) {
        // A proposed block only changes time; WAC checks it before saving.
        const preview = await readPreview();
        if (!preview?.blocks?.[drag.block.index])
          throw new Error('Find time is closed. Open it again in WAC.');
        const blocks = preview.blocks.map((block, i) =>
          i === drag.block.index
            ? {
                start: drag.slot.start.toISOString(),
                end: new Date(drag.slot.start.getTime() + drag.duration * minute).toISOString(),
                manual: true,
              }
            : block,
        );
        await chrome.storage.local.set({ wacPlanPreview: { ...preview, blocks } });
        await loadLocal();
        announce(
          `Proposed block moved to ${timeLabel.format(drag.slot.wall)}. Save in WAC when ready.`,
        );
        return;
      }
      announce(`Checking ${timeLabel.format(drag.slot.wall)}…`);
      const reply = await chrome.runtime.sendMessage({
        type: 'MOVE_BLOCK',
        id: drag.block.id,
        start: drag.slot.start.toISOString(),
      });
      if (!reply?.ok) throw new Error(reply?.error || 'The work block could not be moved.');
      await loadLocal();
      announce(
        `Local plan moved to ${timeLabel.format(drag.slot.wall)}. Publish from WAC when ready.`,
      );
    } catch (error) {
      announce(
        /context invalidated|receiving end does not exist/i.test(error.message)
          ? 'WAC was just updated. Refresh this Google Calendar tab, then drag the block again.'
          : error.message,
        true,
      );
    }
  }
  document.addEventListener('pointerup', () => finishMarkerDrag(false), true);
  document.addEventListener('pointercancel', () => finishMarkerDrag(true), true);
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key === 'Escape' && markerDrag) finishMarkerDrag(true);
    },
    true,
  );
  // Week changes and Google's own re-renders replace the grid; redraw after them.
  if (globalThis.MutationObserver && document.body)
    new MutationObserver((records) => {
      if (
        records.some(
          (record) =>
            !record.target.closest?.('.wac-calendar-marker, #wac-calendar-status') &&
            ![...record.addedNodes, ...record.removedNodes].every((node) =>
              node.classList?.contains('wac-calendar-marker'),
            ),
        )
      )
        scheduleLocal();
    }).observe(document.body, { childList: true, subtree: true });
  loadLocal();

  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'SHOW_CALENDAR_BLOCK') respond(showBlock(message.block, true));
    if (message?.type === 'CALENDAR_DRAG_STATE') {
      if (message.active)
        activeDrag = {
          token: message.token,
          duration: message.duration,
          expires: Date.now() + 120000,
        };
      else if (activeDrag?.token === message.token) {
        activeDrag = null;
        clearHover();
      }
      respond();
    }
  });
})();
