import { WEB_CLIENT_ID } from './google-oauth.mjs';

const ROOT = 'https://www.googleapis.com/calendar/v3';
const TOKEN_KEY = 'wacGoogleToken';
const HINT_KEY = 'wacGoogleAccountHint';
const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.events.freebusy',
];
export { SCOPES };

export function createGoogleClient(
  chromeApi = globalThis.chrome,
  fetcher = fetch,
  { webClientId = WEB_CLIENT_ID } = {},
) {
  // The account picker needs a Web application client. Without one, Chrome's
  // getAuthToken always uses the account signed in to the Chrome profile.
  const accountChoice = () =>
    Boolean(webClientId && chromeApi?.identity?.launchWebAuthFlow && chromeApi?.storage?.session);
  function configured() {
    return accountChoice() || Boolean(chromeApi?.runtime?.getManifest().oauth2?.client_id);
  }
  async function webToken({ interactive = false, selectAccount = false } = {}) {
    if (!interactive && !selectAccount) {
      const { [TOKEN_KEY]: cached } = await chromeApi.storage.session.get(TOKEN_KEY);
      if (cached?.token && cached.expires > Date.now() + 60000) return cached.token;
    }
    const { [HINT_KEY]: hint } = await chromeApi.storage.local.get(HINT_KEY);
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: webClientId,
      response_type: 'token',
      redirect_uri: chromeApi.identity.getRedirectURL(),
      scope: SCOPES.join(' '),
      include_granted_scopes: 'true',
      ...(selectAccount
        ? { prompt: 'select_account consent' }
        : interactive
          ? {}
          : { prompt: 'none' }),
      ...(hint && !selectAccount ? { login_hint: hint } : {}),
    });
    let redirect;
    try {
      redirect = await chromeApi.identity.launchWebAuthFlow({
        url: url.href,
        interactive: interactive || selectAccount,
        abortOnLoadForNonInteractive: false,
        timeoutMsForNonInteractive: 10000,
      });
    } catch {
      throw new Error(
        interactive || selectAccount
          ? 'Google sign-in was closed before it finished.'
          : 'Your Google sign-in expired. Choose Connect Google Calendar to sign in again.',
      );
    }
    const params = new URLSearchParams(new URL(redirect).hash.slice(1));
    if (params.get('error'))
      throw new Error(
        params.get('error') === 'access_denied'
          ? 'Google access was not allowed. Try again and allow calendar access.'
          : 'Your Google sign-in expired. Choose Connect Google Calendar to sign in again.',
      );
    const accessToken = params.get('access_token');
    if (!accessToken) throw new Error('Google sign-in did not return an access token.');
    const granted = (params.get('scope') || '').split(' ');
    if (!granted.includes(SCOPES[0]))
      throw new Error('Allow WAC to manage calendar events, then connect again.');
    await chromeApi.storage.session.set({
      [TOKEN_KEY]: {
        token: accessToken,
        expires: Date.now() + Number(params.get('expires_in') || 3600) * 1000,
      },
    });
    return accessToken;
  }
  async function forgetToken(auth) {
    if (accountChoice()) await chromeApi.storage.session.remove(TOKEN_KEY);
    else await chromeApi.identity.removeCachedAuthToken({ token: auth });
  }
  async function token(interactive = false, options = {}) {
    if (accountChoice()) return webToken({ interactive, ...options });
    if (!configured())
      throw new Error(
        'Google connection needs your OAuth Client ID. Open Settings for the setup steps.',
      );
    const result = await chromeApi.identity.getAuthToken({
      interactive,
      scopes: SCOPES,
      enableGranularPermissions: true,
    });
    if (!result?.token) throw new Error('Google sign-in did not return an access token.');
    return result.token;
  }
  async function request(path, { method = 'GET', body, retry = true, allowMissing = false } = {}) {
    const auth = await token();
    const response = await fetcher(`${ROOT}${path}`, {
      method,
      headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(25000),
    });
    if (response.status === 401 && retry) {
      await forgetToken(auth);
      return request(path, { method, body, retry: false, allowMissing });
    }
    if (allowMissing && [404, 410].includes(response.status)) return null;
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(
        `Google Calendar: ${data.error?.message || `request failed (${response.status})`}`,
      );
      error.status = response.status;
      throw error;
    }
    return data;
  }
  async function busy(start, end) {
    const data = await request('/freeBusy', {
      method: 'POST',
      body: { timeMin: start, timeMax: end, items: [{ id: 'primary' }] },
    });
    const calendar = data.calendars?.primary;
    if (!calendar || calendar.errors?.length)
      throw new Error('Could not check your primary calendar. No plan was created.');
    return calendar.busy || [];
  }
  // chrome.identity uses the account signed in to Chrome, which can differ from
  // the account open on calendar.google.com. The primary calendar's summary is
  // that account's address, so WAC can say where work blocks are going.
  async function account() {
    const data = await request('/calendars/primary/events?maxResults=1&fields=summary%2CtimeZone');
    const summary = String(data.summary || '').trim();
    const email = /^[^\s@]+@[^\s@]+$/.test(summary) ? summary.toLowerCase() : null;
    if (email && accountChoice()) await chromeApi.storage.local.set({ [HINT_KEY]: email });
    return email;
  }
  async function events(start, end) {
    const output = [];
    let pageToken;
    do {
      const params = new URLSearchParams({
        timeMin: start,
        timeMax: end,
        singleEvents: 'true',
        maxResults: '2500',
        orderBy: 'startTime',
      });
      if (pageToken) params.set('pageToken', pageToken);
      const data = await request(`/calendars/primary/events?${params}`);
      for (const e of data.items || []) {
        if (
          e.status === 'cancelled' ||
          e.attendees?.some((a) => a.self && a.responseStatus === 'declined')
        )
          continue;
        output.push({
          id: e.id,
          title: e.summary || '(Untitled)',
          start: e.start?.dateTime || `${e.start?.date}T00:00:00`,
          end: e.end?.dateTime || `${e.end?.date}T00:00:00`,
          allDay: !e.start?.dateTime,
          wac: Boolean(e.extendedProperties?.private?.wacBlockId),
          htmlLink: e.htmlLink,
        });
      }
      pageToken = data.nextPageToken;
      if (output.length > 10000)
        throw new Error('Too many calendar events to display. Try a calendar with fewer events.');
    } while (pageToken);
    return output;
  }
  async function eventId(block, instanceId) {
    const bytes = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`wac-v1:${instanceId}:${block.id}`),
    );
    return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  async function recoverBlock(block, instanceId) {
    const id = await eventId(block, instanceId);
    const existing = await request(`/calendars/primary/events/${id}`, { allowMissing: true });
    if (!existing) return null;
    if (existing.status === 'cancelled') return { deleted: true };
    if (
      existing.extendedProperties?.private?.wacBlockId !== block.id ||
      existing.extendedProperties?.private?.wacInstanceId !== instanceId
    )
      throw new Error('Calendar event identifier conflict. Nothing was overwritten.');
    return existing;
  }
  async function createBlock(block, task, instanceId, reminderCount) {
    const id = await eventId(block, instanceId);
    const summary = `WAC · ${task.course} · ${task.title}`;
    const resource = {
      id,
      summary,
      description: `Work block for: ${task.title}\nDeadline: ${new Date(task.due).toLocaleString()}\nEstimated effort: ${task.estimateMinutes} minutes (${task.effort}).\nCreated by Workload Aware Calendar.`,
      start: { dateTime: block.start },
      end: { dateTime: block.end },
      transparency: 'opaque',
      extendedProperties: {
        private: { wacBlockId: block.id, wacTaskId: task.id, wacInstanceId: instanceId },
      },
      reminders: {
        useDefault: false,
        overrides: [10, 30, 60, 1440, 2880]
          .slice(0, reminderCount)
          .map((minutes) => ({ method: 'popup', minutes })),
      },
    };
    try {
      return await request('/calendars/primary/events?sendUpdates=none', {
        method: 'POST',
        body: resource,
      });
    } catch (error) {
      if (error.status !== 409) throw error;
      const existing = await request(`/calendars/primary/events/${id}`);
      if (existing.status === 'cancelled')
        throw new Error(
          'This work block was deleted in Google Calendar. Refresh your calendar before replanning.',
        );
      if (
        existing.extendedProperties?.private?.wacBlockId !== block.id ||
        existing.extendedProperties?.private?.wacInstanceId !== instanceId
      )
        throw new Error('Calendar event identifier conflict. Nothing was overwritten.');
      return existing;
    }
  }
  return {
    configured,
    request,
    account,
    busy,
    events,
    createBlock,
    recoverBlock,
    accountChoice,
    connect: ({ selectAccount = true } = {}) => token(true, { selectAccount }),
    disconnect: async () => {
      if (!accountChoice()) return chromeApi.identity.clearAllCachedAuthTokens();
      const { [TOKEN_KEY]: cached } = await chromeApi.storage.session.get(TOKEN_KEY);
      await chromeApi.storage.session.remove(TOKEN_KEY);
      await chromeApi.storage.local.remove(HINT_KEY);
      // Revoke so the next connection starts clean; failure here is harmless.
      if (cached?.token)
        await fetcher(
          `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(cached.token)}`,
          { method: 'POST' },
        ).catch(() => {});
    },
    getBlock: (id) =>
      request(`/calendars/primary/events/${encodeURIComponent(id)}`, { allowMissing: true }),
  };
}
