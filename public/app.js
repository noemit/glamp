import { activityActorLabel, newestFirst, messageRow, letterContents, unreadVersion, isMailUnread } from './mailroom.js';
import { enablePush } from './push.js';
import { installPhotoViewer } from './photo-viewer.js';
import { installPullRefresh, observeInboxFit } from './pull-refresh.js';
import { deadlineMonth, monthStart, shiftDay } from './calendar.js';
import { createMarkdownEditor, safeHref } from './vendor/editor.js';

const $ = (id) => document.getElementById(id);
const dialog = $('dialog');
const photoViewer = installPhotoViewer($('photo-viewer'));
const statuses = { open: 'Ongoing', review: 'Review', done: 'Done' };
const views = { inbox: 'Inbox', calendar: 'Calendar', activity: 'Activity', archive: 'Archive' };
const state = {
  owner: false,
  epoch: 0,
  view: 'inbox',
  cards: [],
  activity: [],
  activityWatermark: '',
  agents: new Map(),
  projects: [],
  project: 'all',
  loaded: false,
  loadError: '',
  selectedDay: '',
  filters: {
    type: 'all',
    time: 'all',
    status: 'all',
    agent: 'all',
    unread: false,
  },
};
const agentColors = ['slate', 'sky', 'green', 'amber', 'rose', 'teal'];
const dateTimeFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const timeOnlyFormat = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
let listVersion = 0,
  sheetVersion = 0,
  authVersion = 0;
let searchTimer, toastTimer;
let activeEditor = null;
let activeSaveTimer = null;
let syncEditorUnread = null;

const READ_STORAGE_KEY = 'glamp:read:v1';
function loadReadState() {
  try {
    const raw = localStorage.getItem(READ_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      return {
        seenAt: parsed && typeof parsed.seenAt === 'object' && parsed.seenAt ? parsed.seenAt : {},
        forceUnread: parsed && typeof parsed.forceUnread === 'object' && parsed.forceUnread ? parsed.forceUnread : {},
        allReadBefore: typeof parsed?.allReadBefore === 'string' ? parsed.allReadBefore : '',
        activitySeenAt: typeof parsed?.activitySeenAt === 'string' ? parsed.activitySeenAt : '',
      };
    }
  } catch { /* ignore storage restrictions */ }
  return { seenAt: {}, forceUnread: {}, allReadBefore: '', activitySeenAt: '' };
}
let readState = loadReadState();
function saveReadState() {
  try {
    localStorage.setItem(READ_STORAGE_KEY, JSON.stringify(readState));
  } catch { /* ignore storage quota or private-mode errors */ }
}
function isCardUnread(card) {
  return isMailUnread(card, readState);
}
function markCardRead(card) {
  if (!card?.id) return;
  if (readState.forceUnread) delete readState.forceUnread[card.id];
  const stamp = unreadVersion(card) || card.updatedAt || new Date().toISOString();
  const prev = readState.seenAt[card.id] || '';
  if (stamp > prev) readState.seenAt[card.id] = stamp;
  saveReadState();
}
function markCardUnread(card) {
  if (!card?.id || unreadVersion(card) === null) return;
  readState.forceUnread ??= {};
  readState.forceUnread[card.id] = true;
  saveReadState();
}
function markAllCardsRead() {
  let latest = new Date().toISOString();
  for (const c of state.cards) {
    if (c.updatedAt && c.updatedAt > latest) latest = c.updatedAt;
  }
  readState.allReadBefore = latest;
  readState.forceUnread = {};
  saveReadState();
}
function syncUnreadControls() {
  $('filter-unread').setAttribute('aria-pressed', String(state.filters.unread));
  $('filter-all').setAttribute('aria-pressed', String(!state.filters.unread));
  $('mark-all-read').hidden = state.view !== 'inbox' || !state.cards.some(isCardUnread);
}
const sessionChannel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('glamp-session') : null;
const stale = Symbol('obsolete request');
const idPattern = /^[a-zA-Z0-9_-]{1,128}$/;
const uri = (id) => `/?card=${encodeURIComponent(id)}`;
const cardAPI = (id) => `/api/cards/${encodeURIComponent(id)}`;
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const dayKey = (d) =>
  `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const localDate = (key) => new Date(`${key}T12:00:00`);
const offsetDay = (base, delta) => {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta);
  return dayKey(d);
};

function displayDate(date) {
  return Number.isFinite(date.valueOf()) ? dateFormat.format(date) : '—';
}
function scheduleText(card) {
  return [
    card.startingDate && `Starts ${displayDate(localDate(card.startingDate))}`,
    card.endingDate && `Due ${displayDate(localDate(card.endingDate))}`,
  ].filter(Boolean).join(' · ');
}
function cardTimeBucket(card, now = new Date()) {
  const today = dayKey(now);
  if (state.view === 'calendar') {
    const due = card.endingDate;
    if (!due) return 'unscheduled';
    return due === today ? 'today' : due > today ? 'upcoming' : 'past';
  }
  const start = card.startingDate || card.endingDate;
  const end = card.endingDate || card.startingDate;
  if (!start) return 'unscheduled';
  if (start <= today && today <= end) return 'today';
  if (start > today) return 'upcoming';
  return 'past';
}
function timePillInfo(card, now = new Date()) {
  const start = card.startingDate || card.endingDate;
  const end = card.endingDate || card.startingDate;
  if (!start) return null;
  const today = dayKey(now);
  const tomorrow = offsetDay(now, 1);
  const yesterday = offsetDay(now, -1);
  if (start <= today && today <= end) return { label: 'Today', cls: 'time-today' };
  if (start === tomorrow) return { label: 'Tomorrow', cls: 'time-tomorrow' };
  if (end === yesterday) return { label: 'Yesterday', cls: 'time-past' };
  if (start > today) return { label: 'Upcoming', cls: 'time-upcoming' };
  return { label: 'Past', cls: 'time-past' };
}

// Data is always inserted as text. No card, filename, status, or server error is HTML.
function node(tag, cls = '', text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg'),
    use = document.createElementNS(ns, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}
function button(label, onClick, cls = 'btn', glyph) {
  const b = node('button', cls);
  b.type = 'button';
  if (glyph) b.append(icon(glyph));
  if (label) b.append(label);
  b.addEventListener('click', onClick);
  return b;
}
function iconButton(label, glyph, click) {
  const b = button('', click, 'btn icon-only', glyph);
  b.setAttribute('aria-label', label);
  return b;
}
function cardLink(card, cls = 'card-title', label = card.title) {
  const a = node('a', cls, label);
  a.href = uri(card.id);
  a.dataset.card = card.id;
  return a;
}
function badge(status) {
  return node(
    'span',
    `status ${Object.hasOwn(statuses, status) ? status : 'open'}`,
    statuses[status] || 'Ongoing',
  );
}
function timePill(card) {
  const info = timePillInfo(card);
  return info ? node('span', `pill ${info.cls}`, info.label) : null;
}
function agentColor(name) {
  const profile = state.agents.get(name.toLowerCase());
  if (profile && agentColors.includes(profile.color)) return profile.color;
  let hash = 0;
  for (const ch of name.toLowerCase()) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  return agentColors[hash % agentColors.length];
}
function initials(name) {
  const parts = name.trim().split(/[\s_-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.trim().slice(0, 2).toUpperCase();
}
function avatarBadge(name, large = false) {
  const el = node('span', `avatar color-${agentColor(name)}${large ? ' lg' : ''}`, initials(name));
  const profile = state.agents.get(name.toLowerCase());
  el.title = profile?.role ? `${name} · ${profile.role}` : name;
  el.setAttribute('aria-hidden', 'true');
  return el;
}
function avatarStack(names) {
  const stack = node('span', 'avatar-stack');
  for (const name of names.slice(0, 4)) stack.append(avatarBadge(name));
  return stack;
}
function message(error) {
  return error instanceof TypeError
    ? 'Could not reach the workspace. Check your connection and try again.'
    : error?.message || 'Something went wrong. Please try again.';
}
function notify(text) {
  clearTimeout(toastTimer);
  $('notice').textContent = text;
  toastTimer = setTimeout(() => {
    $('notice').textContent = '';
  }, 5500);
}
function sheetMessage(text) {
  if (!$('doc-view').hidden && !dialog.open) $('doc-message').textContent = text;
  else $('dialog-message').textContent = text;
}
async function request(path, options = {}, privateData = true) {
  const epoch = state.epoch;
  if (privateData && !state.owner) throw stale;
  const res = await fetch(path, {
    ...options,
    credentials: 'same-origin',
    cache: 'no-store',
    redirect: 'error',
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (epoch !== state.epoch) throw stale;
  if (privateData && (res.status === 401 || res.status === 403)) {
    lock('Your session has ended. Sign in to open the workspace again.');
    throw stale;
  }
  if (!res.ok)
    throw new Error(
      typeof data?.error === 'string' ? data.error : `Request failed (${res.status}). Please try again.`,
    );
  return data;
}
const json = (method, value) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(value),
});

const defaultFilters = view => ({ type: 'all', time: 'all', status: 'all', agent: 'all', unread: view === 'inbox' });
const viewFilters = new Map();
function persistCurrentViewFilters() { viewFilters.set(state.view, { ...state.filters }); }
function syncFilterInputs() {
  $('filter-type').value = state.filters.type;
  $('filter-time').value = state.filters.time;
  $('filter-status').value = state.filters.status;
  const agentSelect = $('filter-agent');
  const hasOpt = [...agentSelect.options].some((o) => o.value === state.filters.agent);
  agentSelect.value = hasOpt ? state.filters.agent : 'all';
  syncFilterChips();
}
function loadFiltersForView(view) {
  state.filters = { ...(viewFilters.get(view) || defaultFilters(view)) };
  syncFilterInputs();
}

function resetFilters(persist = true) {
  state.filters = defaultFilters(state.view);
  if (persist) persistCurrentViewFilters();
  syncFilterInputs();
}

function syncProjectOptions() {
  const select = $('project-select');
  const names = new Map();
  for (const p of state.projects) names.set(p.name.toLowerCase(), p.name);
  let hasUnassigned = false;
  for (const card of state.cards) {
    if (card.project) {
      if (!names.has(card.project.toLowerCase())) names.set(card.project.toLowerCase(), card.project);
    } else {
      hasUnassigned = true;
    }
  }
  const sorted = [...names.values()].sort((a, b) => a.localeCompare(b));
  const current = state.project;
  select.replaceChildren();
  const allOpt = node('option', '', 'All projects');
  allOpt.value = 'all';
  select.append(allOpt);
  for (const name of sorted) {
    const opt = node('option', '', name);
    opt.value = name;
    select.append(opt);
  }
  if (hasUnassigned && sorted.length) {
    const noneOpt = node('option', '', 'Unassigned');
    noneOpt.value = '__unassigned__';
    select.append(noneOpt);
  }
  if (current !== 'all' && current !== '__unassigned__' && !names.has(current.toLowerCase())) {
    state.project = 'all';
  } else if (current === '__unassigned__' && (!hasUnassigned || !sorted.length)) {
    state.project = 'all';
  }
  select.value = state.project;
}

function syncAgentOptions() {
  const select = $('filter-agent');
  const names = new Map();
  for (const profile of state.agents.values()) names.set(profile.name.toLowerCase(), profile.name);
  for (const card of state.cards) {
    for (const name of card.contributors || (card.author ? [card.author] : [])) {
      if (!names.has(name.toLowerCase())) names.set(name.toLowerCase(), name);
    }
    if (card.assignee && !names.has(card.assignee.toLowerCase())) {
      names.set(card.assignee.toLowerCase(), card.assignee);
    }
  }
  const sorted = [...names.values()].sort((a, b) => a.localeCompare(b));
  const current = state.filters.agent;
  select.replaceChildren(node('option', '', 'All'));
  select.firstElementChild.value = 'all';
  for (const name of sorted) {
    const opt = node('option', '', name);
    opt.value = name.toLowerCase();
    select.append(opt);
  }
  if (current !== 'all' && !names.has(current)) {
    state.filters.agent = 'all';
  }
  select.value = state.filters.agent;
  $('chip-agent-wrap').hidden = sorted.length === 0 && state.filters.agent === 'all';
  syncFilterChips();
}

function syncFilterChips() {
  for (const key of ['type', 'time', 'status']) {
    const chip = $(`chip-${key}-wrap`);
    chip.hidden = state.view === 'activity';
    chip.classList.toggle('active', state.filters[key] !== 'all');
  }
  $('chip-agent-wrap').classList.toggle('active', state.filters.agent !== 'all');
  $('filter-clear').hidden = !hasActiveFilters();
  syncUnreadControls();
}

function lock(reason = '') {
  ++state.epoch;
  photoViewer.close();
  calendarWrites.clear();
  ++authVersion;
  ++listVersion;
  ++sheetVersion;
  clearTimeout(searchTimer);
  clearTimeout(toastTimer);
  clearTimeout(activeSaveTimer);
  activeSaveTimer = null;
  if (activeEditor) {
    activeEditor.destroy();
    activeEditor = null;
  }
  activeFlushSave = null;
  state.owner = false;
  state.loaded = false;
  state.cards = [];
  state.activity = [];
  state.activityWatermark = '';
  state.agents = new Map();
  state.projects = [];
  state.project = 'all';
  state.loadError = '';
  state.view = 'inbox';
  clearReading();
  viewFilters.clear();
  $('account').open = false;
  $('letter').replaceChildren();
  $('mail-list').replaceChildren();
  $('project-select').replaceChildren();
  $('filter-agent').replaceChildren();
  state.selectedDay = '';
  resetFilters(false);
  $('workspace').hidden = true;
  $('doc-view').hidden = true;
  $('doc-detail').replaceChildren();
  $('doc-message').textContent = '';
  $('views').hidden = true;
  $('project-switcher').hidden = true;
  $('account').hidden = true;
  $('open-archive').hidden = true;
  if (dialog.open) dialog.close();
  $('detail').replaceChildren();
  $('results').replaceChildren();
  $('notice').textContent = '';
  sheetMessage('');
  $('search').value = '';
  $('token').value = '';
  $('login-error').textContent = reason;
  $('push').lastElementChild.textContent = 'Enable push';
  $('push').disabled = false;
  $('boot').hidden = true;
  $('private-label').hidden = false;
  $('gate').hidden = false;
  $('login').disabled = false;
}

async function checkSession(restore = false) {
  const check = ++authVersion;
  try {
    const session = await request('/api/session', {}, false);
    if (check !== authVersion) return;
    if (session?.authenticated !== true || session?.owner !== true) {
      lock(state.owner ? 'Your session has ended. Sign in again.' : '');
      return;
    }
    if (state.owner || !restore) return;
    ++state.epoch;
    state.owner = true;
    $('token').value = '';
    $('gate').hidden = true;
    $('private-label').hidden = true;
    $('boot').hidden = true;
    $('workspace').hidden = false;
    $('views').hidden = false;
    $('project-switcher').hidden = false;
    $('account').hidden = false;
    $('open-archive').hidden = false;
    loadFiltersForView(state.view);
    const arrival = performance.getEntriesByType('navigation')[0]?.type === 'navigate';
    syncLocation(arrival);
    $('login').disabled = false;
  } catch (error) {
    if (error !== stale && check === authVersion) lock(message(error));
  }
}

$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('login').disabled) return;
  $('login').disabled = true;
  $('login-error').textContent = '';
  const check = ++authVersion;
  try {
    await request('/api/session', json('POST', { token: $('token').value }), false);
    if (check !== authVersion) return;
    $('token').value = '';
    await checkSession(true);
    if (state.owner && !dialog.open) $('workspace-title').focus();
    else if (!state.owner && !$('login-error').textContent)
      $('login-error').textContent = 'An owner token is required.';
  } catch (error) {
    if (error !== stale && check === authVersion) {
      $('login-error').textContent = message(error);
      $('token').select();
    }
  } finally {
    $('login').disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  lock();
  replaceCardURL(null);
  $('login').disabled = true;
  try {
    await request('/api/session', { method: 'DELETE' }, false);
    sessionChannel?.postMessage('signed-out');
  } catch (error) {
    if (error !== stale)
      $('login-error').textContent =
        'Workspace hidden, but sign-out could not be confirmed. Reconnect and sign out again.';
  } finally {
    $('login').disabled = false;
    $('token').focus();
  }
});

sessionChannel?.addEventListener('message', (e) => {
  if (e.data === 'signed-out') lock('Signed out in another tab.');
});
let lastInboxDay = dayKey(new Date()), midnightTimer;
function syncInboxDay() {
  const now = new Date(), today = dayKey(now);
  if (today !== lastInboxDay) {
    lastInboxDay = today;
    if (state.owner && state.view === 'inbox') render();
    syncEditorUnread?.();
  }
  // Local midnight, not a fixed 24 hours: also rearm when returning from sleep.
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  clearTimeout(midnightTimer);
  midnightTimer = setTimeout(syncInboxDay, Math.max(1, next - now));
}
function recheck() {
  if (!document.hidden) syncInboxDay();
  if (state.owner && !document.hidden) checkSession();
}
window.addEventListener('focus', recheck);
window.addEventListener('pageshow', (e) => {
  if (e.persisted) {
    lock();
    checkSession(true);
  }
});
document.addEventListener('visibilitychange', recheck);
setInterval(recheck, 60000);

$('push').addEventListener('click', async () => {
  const epoch = state.epoch;
  $('push').disabled = true;
  try {
    await enablePush();
    if (epoch === state.epoch) {
      $('push').lastElementChild.textContent = 'Push enabled';
      notify('Notifications enabled on this device.');
    }
  } catch (error) {
    if (epoch !== state.epoch) return;
    await checkSession();
    if (epoch === state.epoch) {
      $('push').disabled = false;
      notify(message(error));
    }
  }
});

$('project-select').addEventListener('change', (e) => {
  state.project = e.target.value;
  resetReadingForFilters();
  syncFilterChips();
  render();
});
$('new-project').addEventListener('click', () => showNewProject());
$('manage-agents').addEventListener('click', () => showAgentsManager());
$('brand-home').addEventListener('click', () => {
  if (!state.owner) {
    location.reload();
    return;
  }
  if (dialog.open) closeDialog();
  goView('inbox', { home: true });
});
$('refresh-app').addEventListener('click', async () => {
  const btn = $('refresh-app');
  if (btn.disabled) return;
  btn.disabled = true;
  btn.classList.add('is-spinning');
  try {
    clearTimeout(activeSaveTimer);
    activeSaveTimer = null;
    const flusher = activeFlushSave;
    activeFlushSave = null;
    if (flusher) await Promise.resolve(flusher()).catch(() => {});
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
      if (reg) await reg.update().catch(() => {});
    }
  } finally {
    location.reload();
  }
});

for (const key of ['type', 'time', 'status', 'agent']) {
  $(`filter-${key}`).addEventListener('change', e => {
    state.filters[key] = e.target.value;
    persistCurrentViewFilters();
    resetReadingForFilters();
    syncFilterChips();
    render();
  });
}
for (const key of ['unread', 'all']) {
  $(`filter-${key}`).addEventListener('click', () => {
    state.filters.unread = key === 'unread';
    persistCurrentViewFilters();
    resetReadingForFilters();
    render();
  });
}
$('mark-all-read').addEventListener('click', () => {
  markAllCardsRead();
  resetReadingForFilters();
  render();
  notify('All cards marked as read.');
});
$('filter-clear').addEventListener('click', () => {
  $('search').value = '';
  state.project = 'all';
  resetFilters();
  resetReadingForFilters();
  refresh();
});

// Server search feeds all card views. Activity has its own authenticated event stream.
async function refresh({ keepInbox = false } = {}) {
  const version = ++listVersion;
  const query = $('search').value.trim();
  const retain = keepInbox && state.loaded && state.view === 'inbox';
  if (retain) {
    $('mail-list').setAttribute('aria-busy', 'true');
  } else {
    state.loaded = false;
    state.loadError = '';
    render();
  }
  try {
    const archivedParam = state.view === 'archive' ? '&archived=true' : '';
    const cardsPromise = request(`/api/cards?q=${encodeURIComponent(state.view === 'activity' ? '' : query)}${archivedParam}`);
    const activityPromise = state.view === 'activity'
      ? request('/api/activity?limit=80')
      : Promise.resolve(null);
    const [cardsRes, agentsRes, projectsRes, activityRes] = await Promise.all([
      cardsPromise,
      request('/api/agents').catch(() => ({ agents: [] })),
      request('/api/projects').catch(() => ({ projects: [] })),
      activityPromise,
    ]);
    if (version !== listVersion) return;
    state.cards = cardsRes.cards;
    state.agents = new Map((agentsRes?.agents || []).map((a) => [a.name.toLowerCase(), a]));
    state.projects = projectsRes?.projects || [];
    if (activityRes) {
      state.activity = activityRes.events || [];
      if (state.activity.length) {
        const newest = state.activity[0].timestamp;
        if (!readState.activitySeenAt || newest > readState.activitySeenAt) {
          readState.activitySeenAt = newest;
          saveReadState();
        }
      }
    }
    state.loaded = true;
    syncProjectOptions();
    syncAgentOptions();
    render();
    return true;
  } catch (error) {
    if (error !== stale && version === listVersion && state.owner) {
      if (retain) {
        $('mail-list').setAttribute('aria-busy', 'false');
        notify(`Inbox not refreshed. ${message(error)}`);
        return false;
      }
      state.cards = [];
      state.activity = [];
      state.loadError = message(error);
      render();
    }
  }
}
$('search').addEventListener('input', () => {
  resetReadingForFilters();
  syncFilterChips();
  if (state.view === 'activity') {
    render();
    return;
  }
  clearTimeout(searchTimer);
  ++listVersion;
  state.loaded = false;
  state.loadError = '';
  render();
  searchTimer = setTimeout(refresh, 170);
});
function goView(view, { home = false, push = true } = {}) {
  if (!state.owner || !Object.hasOwn(views, view)) return;
  clearTimeout(searchTimer);
  if (dialog.open) closeDialog();
  if (!$('doc-view').hidden) closeDoc(false);
  if (view === 'activity' && state.view !== 'activity') state.activityWatermark = readState.activitySeenAt || '';
  state.view = view;
  clearReading();
  $('account').open = false;
  $('search').value = '';
  if (home) { state.project = 'all'; viewFilters.delete('inbox'); }
  loadFiltersForView(view);
  replaceCardURL(null, push);
  $('main').scrollTop = 0;
  return refresh();
}
$('views').addEventListener('click', e => {
  const tab = e.target.closest('[data-view]');
  if (tab) goView(tab.dataset.view);
});
$('open-archive').addEventListener('click', () => goView('archive'));
$('doc-back').addEventListener('click', () => closeDoc(true));
$('add').addEventListener('click', () => { clearReading(); replaceCardURL(null); showEditor(null); });
document.addEventListener('click', e => {
  if (e.target.closest('#account > summary, #filter-bar')) return;
  if ($('account').open) $('account').open = false;
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && $('account').open) {
    $('account').open = false;
    $('account').querySelector('summary').focus();
    e.preventDefault();
  }
});

function empty(title, description, glyph, action) {
  const wrap = node('div', 'empty'),
    stamp = node('span', 'empty-mark');
  stamp.append(icon(glyph));
  wrap.append(stamp, node('h3', '', title), node('p', '', description));
  if (action) wrap.append(action);
  return wrap;
}

function hasActiveFilters() {
  return Boolean($('search').value.trim()) || state.project !== 'all' || ['type', 'time', 'status', 'agent'].some(key => state.filters[key] !== 'all');
}

function applyFilters(cards) {
  const now = new Date();
  return cards.filter((card) => {
    if (state.project === '__unassigned__') {
      if (card.project) return false;
    } else if (state.project !== 'all' && (card.project || '').toLowerCase() !== state.project.toLowerCase()) return false;
    if (state.filters.type === 'note' && card.isTask || state.filters.type === 'task' && !card.isTask) return false;
    if (state.filters.status !== 'all' && card.status !== state.filters.status) return false;
    if (state.filters.time !== 'all' && cardTimeBucket(card, now) !== state.filters.time) return false;
    if (state.filters.agent !== 'all') {
      const members = card.contributors || (card.author ? [card.author] : []);
      const assignedMatch = (card.assignee || '').toLowerCase() === state.filters.agent;
      if (!assignedMatch && !members.some((name) => name.toLowerCase() === state.filters.agent)) return false;
    }
    return true;
  });
}

function filterActivity(events) {
  const q = $('search').value.trim().toLowerCase();
  return events.filter((ev) => {
    if (state.project === '__unassigned__') {
      if (ev.project) return false;
    } else if (state.project !== 'all') {
      if ((ev.project || '').toLowerCase() !== state.project.toLowerCase()) return false;
    }
    if (state.filters.agent !== 'all') {
      if ((ev.actor || '').toLowerCase() !== state.filters.agent) return false;
    }
    if (q) {
      const hay = `${ev.actor || ''} ${ev.cardTitle || ''} ${ev.detail || ''} ${ev.project || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

// Selection is separate from unread state. Previewing does not acknowledge a card.
// A reading session keeps its original order even after rows leave the Unread list.
const mail = { id: '', opened: false, sequence: [], galleryKey: '', gallery: null };
function clearReading() {
  Object.assign(mail, { id: '', opened: false, sequence: [], galleryKey: '', gallery: null });
}
function resetReadingForFilters() {
  if (state.view !== 'inbox') return;
  clearReading();
  if ($('doc-view').hidden) replaceCardURL(null);
}
function scopedMail() { return applyFilters(state.cards).filter(c => !c.archived).sort(newestFirst); }
function visibleMail(cards) { return state.filters.unread ? cards.filter(isCardUnread) : cards; }
function acknowledge(card) {
  if (!isCardUnread(card)) return;
  markCardRead(card);
  if (!card.isTask) request(`${cardAPI(card.id)}/read`, { method: 'POST' }).catch(error => {
    if (error === stale) return;
    markCardUnread(card);
    render();
    notify(`Could not record the read: ${message(error)}`);
  });
}
function selectLetter(card, { explicit = true, step = false, url = true } = {}) {
  const ids = visibleMail(scopedMail()).map(c => c.id);
  if (!step) mail.sequence = ids.includes(card.id) ? ids : [card.id, ...ids];
  const wasOpen = mail.opened;
  mail.id = card.id;
  mail.opened = true;
  if (explicit) acknowledge(card);
  if (url) replaceCardURL(card.id, !wasOpen && !step);
  render();
  $('letter').parentElement.scrollTop = 0;
  $('letter-title')?.focus({ preventScroll: true });
}
function backToMail() {
  const id = mail.id;
  clearReading();
  replaceCardURL(null);
  render();
  ($('mail-list').querySelector(`[data-message="${CSS.escape(id)}"]`) || $('mail-list').querySelector('a') || $('filter-unread')).focus();
}
$('mail-back').addEventListener('click', backToMail);
for (const [which, delta] of [['prev', -1], ['next', 1]]) {
  $(`mail-${which}`).addEventListener('click', () => {
    if (!mail.sequence.length) mail.sequence = visibleMail(scopedMail()).map(c => c.id);
    const next = mail.sequence[mail.sequence.indexOf(mail.id) + delta];
    const card = state.cards.find(c => c.id === next);
    if (card) selectLetter(card, { step: true });
  });
}
$('mail-list').addEventListener('click', e => {
  const a = e.target.closest('a[data-message]');
  if (!a || e.button || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
  e.preventDefault();
  const card = state.cards.find(c => c.id === a.dataset.message);
  if (card) selectLetter(card);
});
$('mail-list').addEventListener('keydown', e => {
  const a = e.target.closest('a[data-message]');
  if (!a || e.ctrlKey || e.altKey || e.metaKey) return;
  const rows = [...$('mail-list').querySelectorAll('a')], index = rows.indexOf(a);
  const next = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: rows.length - 1 }[e.key];
  if (next !== undefined) { e.preventDefault(); rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus(); }
  else if (e.key === ' ') { e.preventDefault(); a.click(); }
});
$('inbox-view').addEventListener('keydown', e => {
  if (e.key === 'Escape' && mail.opened) { e.preventDefault(); backToMail(); }
});
function imageZoomButton(img, url) {
  const trigger = button('', () => photoViewer.open(url, img.alt, trigger), 'image-zoom');
  trigger.setAttribute('aria-label', `Enlarge ${img.alt}`);
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.append(img);
  return trigger;
}
function letterGallery(card) {
  const key = `${card.id}:${card.updatedAt}`;
  if (mail.galleryKey === key && mail.gallery) return mail.gallery;
  const gallery = node('div', 'mail-gallery');
  mail.gallery = gallery;
  mail.galleryKey = key;
  request(`${cardAPI(card.id)}/images`).then(({ images }) => {
    if (mail.gallery !== gallery) return;
    for (const item of images) {
      const url = safeImageURL(item.url);
      if (!url) continue;
      const figure = node('figure'), img = node('img');
      img.loading = 'lazy';
      img.alt = item.caption || item.name || 'Card attachment';
      img.src = url;
      figure.append(imageZoomButton(img, url));
      if (item.caption) figure.append(node('figcaption', '', item.caption));
      gallery.append(figure);
    }
  }).catch(error => {
    if (error !== stale && mail.gallery === gallery) gallery.append(node('p', 'help', 'Attachments could not be loaded.'));
  });
  return gallery;
}
function pinLetter(card) {
  if (!mail.sequence.length) mail.sequence = visibleMail(scopedMail()).map(c => c.id);
  if (!mail.opened) replaceCardURL(card.id, true);
  mail.opened = true;
}
function letterActions(card) {
  const actions = node('div', 'mail-actions');
  if (card.isTask) {
    const done = card.status === 'done';
    const task = button(done ? 'Reopen task' : 'Mark done', async () => {
      pinLetter(card);
      task.disabled = true;
      try {
        const { card: saved } = await request(cardAPI(card.id), json('PATCH', { status: done ? 'open' : 'done' }));
        markCardRead(saved);
        syncCardInState(saved);
        render();
        if (mail.id === saved.id) $('mail-task-action')?.focus({ preventScroll: true });
        notify(done ? 'Task reopened.' : 'Task marked done.');
      } catch (error) { if (error !== stale) { task.disabled = false; notify(message(error)); } }
    }, done ? '' : 'mail-primary', done ? 'refresh' : 'check');
    task.id = 'mail-task-action';
    actions.append(task);
  }
  const readButton = button(isCardUnread(card) ? 'Mark read' : 'Mark unread', () => {
    pinLetter(card);
    if (isCardUnread(card)) acknowledge(card); else markCardUnread(card);
    render();
    $('mail-read-action')?.focus({ preventScroll: true });
  }, 'mail-secondary');
  readButton.id = 'mail-read-action';
  readButton.hidden = unreadVersion(card) === null;
  actions.append(readButton, button('Open editor', () => {
    replaceCardURL(card.id, true, true);
    openCard(card.id);
  }, 'mail-secondary', 'edit'));
  return actions;
}
function renderInbox() {
  const list = $('mail-list'), letter = $('letter');
  const scoped = scopedMail(), rows = visibleMail(scoped);
  let card = scoped.find(c => c.id === mail.id);
  if ((!mail.opened && !rows.includes(card)) || !card) card = rows[0];
  if (!card || card.id !== mail.id) { clearReading(); mail.id = card?.id || ''; }
  if (mail.sequence.length) {
    const scopedIds = new Set(scoped.map(c => c.id));
    mail.sequence = mail.sequence.filter(id => scopedIds.has(id));
  }
  const ids = mail.sequence.length ? mail.sequence : rows.map(c => c.id), index = ids.indexOf(mail.id);
  $('mail-prev').disabled = !state.loaded || index < 1;
  $('mail-next').disabled = !state.loaded || index < 0 || index === ids.length - 1;
  $('inbox-view').classList.toggle('show-letter', !!card && mail.opened && state.loaded);
  list.setAttribute('aria-busy', String(!state.loaded && !state.loadError));
  list.replaceChildren();
  if (!state.loaded || state.loadError) {
    const loading = node('li', 'mail-placeholder', state.loadError || 'Loading inbox…');
    if (state.loadError) loading.append(' ', button('Try again', refresh));
    list.append(loading);
    letter.replaceChildren();
    return;
  }
  for (const row of rows) list.append(messageRow(row, { current: row.id === mail.id, unread: isCardUnread(row), showDot: !state.filters.unread, node, href: uri(row.id) }));
  if (!rows.length) list.append(node('li', 'mail-placeholder', hasActiveFilters() ? 'No messages match your filters.' : state.filters.unread ? 'No unread messages.' : 'No messages yet.'));
  if (!card) {
    const title = node('h2', '', hasActiveFilters() ? 'No matching messages.' : state.filters.unread ? 'You’re all caught up.' : 'Your inbox is empty.');
    title.id = 'letter-title';
    letter.replaceChildren(title, node('p', 'mail-intro', hasActiveFilters() ? 'Change your filters in the workspace menu.' : state.filters.unread ? 'Choose All to revisit a message.' : 'Create a card from the workspace menu.'));
  } else {
    letter.replaceChildren(...letterContents(card, { node, renderBody, actions: letterActions(card), gallery: letterGallery(card) }), commentSection(card, sheetVersion));
  }
}

function render() {
  if (!state.owner) return;
  for (const tab of $('views').querySelectorAll('button')) {
    if (tab.dataset.view === state.view) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  document.title = `${views[state.view]} · Glamp`;
  $('workspace-title').textContent = views[state.view];
  $('add').hidden = state.view === 'archive';
  $('inbox-view').hidden = state.view !== 'inbox';
  $('view-page').hidden = state.view === 'inbox';
  const results = $('results');
  results.replaceChildren();
  syncUnreadControls();
  if (state.view === 'inbox') { renderInbox(); return; }
  results.setAttribute('aria-busy', String(!state.loaded && !state.loadError));
  if (state.loadError) results.append(empty('Could not load workspace', state.loadError, 'book', button('Try again', refresh)));
  else if (!state.loaded) results.append(node('p', 'quiet', 'Loading…'));
  else if (state.view === 'activity') results.append(activityView(filterActivity(state.activity)));
  else {
    const cards = applyFilters(state.cards);
    if (state.view === 'calendar') results.append(calendarView(cards));
    else if (!cards.length) results.append(empty(hasActiveFilters() ? 'No matching archived cards' : 'Archive is empty', 'Archived cards can be restored here.', 'archive'));
    else {
      const list = node('ul', 'archive-list');
      for (const card of cards) {
        const li = node('li');
        li.append(cardLink(card));
        list.append(li);
      }
      results.append(list);
    }
  }
}

const tableSepRe = /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/;
const hrRe = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const fenceRe = /^\s*(```|~~~)/;

function unreadDot() {
  const dot = node('span', 'unread-dot');
  dot.title = 'Unread updates';
  dot.setAttribute('aria-label', 'Unread');
  return dot;
}

function activityView(events) {
  if (!events.length) {
    return hasActiveFilters()
      ? empty(
          'No matching activity',
          'Try clearing your search or agent filter.',
          'activity',
          button('Clear filters', () => {
            $('search').value = '';
            resetFilters();
            render();
          }),
        )
      : empty(
          'No activity yet',
          'New actions from you and your agents will appear here.',
          'activity',
          button('Add Notes', () => showEditor(null), 'btn primary', 'plus'),
        );
  }
  const wrap = node('div', 'activity-feed');
  const now = new Date();
  const today = dayKey(now);
  const yesterday = offsetDay(now, -1);
  const groups = new Map();
  for (const ev of events) {
    const dt = new Date(ev.timestamp);
    const key = Number.isFinite(dt.valueOf()) ? dayKey(dt) : 'unknown';
    let arr = groups.get(key);
    if (!arr) {
      arr = [];
      groups.set(key, arr);
    }
    arr.push(ev);
  }
  const verbs = {
    'card.created': 'created',
    'card.updated': 'updated',
    'card.read': 'read',
    'card.done': 'marked done:',
    'card.reopened': 'reopened',
    'comment.created': 'commented on',
    'image.added': 'attached an image to',
  };
  for (const [key, list] of groups.entries()) {
    const sec = node('section', 'activity-day');
    const headingLabel =
      key === today ? 'Today' : key === yesterday ? 'Yesterday' : key === 'unknown' ? 'Earlier' : displayDate(localDate(key));
    sec.append(node('h3', 'activity-day-head', headingLabel));
    const ul = node('div', 'activity-list');
    for (const ev of list) {
      const isNew = Boolean(state.activityWatermark && ev.timestamp > state.activityWatermark);
      const row = node('article', `activity-row${isNew ? ' is-new' : ''}`);
      const main = node('div', 'activity-main');
      const line = node('div', 'activity-line');
      line.append(
        node('strong', 'activity-actor', activityActorLabel(ev)),
        ' ',
        node('span', 'activity-verb', verbs[ev.type] || 'updated'),
        ' ',
        cardLink({ id: ev.cardId, title: ev.cardTitle }, 'activity-card-link', ev.cardTitle),
      );
      main.append(line);
      if (ev.detail) {
        const snip = node('p', 'activity-detail');
        appendInline(ev.detail, snip, { links: false });
        main.append(snip);
      }
      const stamp = new Date(ev.timestamp);
      const meta = node('div', 'activity-time');
      if (isNew) meta.append(unreadDot());
      meta.append(node('span', '', Number.isFinite(stamp.valueOf()) ? timeOnlyFormat.format(stamp) : ''));
      row.append(meta, main);
      ul.append(row);
    }
    sec.append(ul);
    wrap.append(sec);
  }
  return wrap;
}

const calFormat = (options) => new Intl.DateTimeFormat(undefined, { ...options, calendar: 'gregory', timeZone: 'UTC' });
const calMonthFormat = calFormat({ month: 'long', year: 'numeric' });
const calDayFormat = calFormat({ weekday: 'long', month: 'long', day: 'numeric' });
const calFullFormat = calFormat({ dateStyle: 'full' });
const dueCount = (n) => `${n} ${n === 1 ? 'item' : 'items'} due`;

// Keep writes scoped to the task: changing dates while a PATCH is in flight
// must not enable a second write or take the user back to the previous day.
const calendarWrites = new Map();
function calendarTaskCheckbox(card) {
  const label = node('label', 'calendar-check');
  const box = node('input');
  box.type = 'checkbox';
  box.dataset.calendarTask = card.id;
  box.setAttribute('aria-label', `Completed: ${card.title}`);
  box.checked = calendarWrites.get(card.id)?.checked ?? (card.status === 'done');
  box.disabled = calendarWrites.has(card.id);
  label.title = box.checked ? 'Reopen task' : 'Mark done';
  label.append(box);
  box.addEventListener('change', async () => {
    if (calendarWrites.has(card.id)) return;
    const write = { checked: box.checked };
    const hadFocus = document.activeElement === box;
    calendarWrites.set(card.id, write);
    box.disabled = true;
    try {
      const { card: saved } = await request(cardAPI(card.id), json('PATCH', { status: write.checked ? 'done' : 'open' }));
      markCardRead(saved);
      syncCardInState(saved);
      notify(write.checked ? 'Task marked done.' : 'Task reopened.');
    } catch (error) {
      if (error !== stale) notify(`Could not update task. ${message(error)}`);
    } finally {
      if (calendarWrites.get(card.id) === write) {
        calendarWrites.delete(card.id);
        const restoreFocus = hadFocus && box.isConnected && [box, document.body].includes(document.activeElement);
        // Rebuild from the last confirmed card, including on error. Keep the
        // current view/day and reapply any active status filter.
        if (state.view === 'activity') refresh(); else render();
        if (restoreFocus && state.view === 'calendar') {
          const focus = document.querySelector(`input[data-calendar-task="${CSS.escape(card.id)}"]`) ||
            document.querySelector('.cal-day[aria-pressed="true"]');
          focus?.focus({ preventScroll: true });
        }
      }
    }
  });
  return label;
}

function calendarView(cards) {
  const cal = node('div', 'deadline-calendar');
  const head = node('div', 'cal-head');
  const monthHeading = node('h2');
  monthHeading.id = 'cal-month';
  const controls = node('div', 'cal-actions');
  const move = (offset) => {
    const first = monthStart(state.selectedDay, offset);
    if (!first) return;
    const today = dayKey(new Date());
    draw(monthStart(today) === first ? today : first);
  };
  const previous = iconButton('Previous month', 'prev', () => move(-1));
  const next = iconButton('Next month', 'next', () => move(1));
  controls.append(button('Today', () => draw(dayKey(new Date()), true), 'cal-today'), previous, next);
  head.append(monthHeading, controls);

  const table = node('table', 'cal-month-grid');
  table.setAttribute('aria-labelledby', monthHeading.id);
  const hint = node('p', 'sr-only', 'Use the arrow keys to select a date. Deadlines for that date follow the calendar.');
  hint.id = 'cal-help';
  table.setAttribute('aria-describedby', hint.id);
  const thead = node('thead'), headings = node('tr');
  for (const weekday of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']) {
    const th = node('th', '', weekday.slice(0, 3));
    th.scope = 'col';
    th.abbr = weekday;
    headings.append(th);
  }
  thead.append(headings);
  const tbody = node('tbody');
  table.append(thead, tbody);

  const selection = node('section', 'cal-selection');
  const dayHeading = node('h3');
  dayHeading.id = 'cal-selected-day';
  selection.setAttribute('aria-labelledby', dayHeading.id);
  const agenda = node('div');
  selection.append(dayHeading, agenda);
  const summary = node('p', 'sr-only');
  summary.setAttribute('role', 'status');
  cal.append(head, hint, table, selection, summary);

  let displayedMonth, model;
  function draw(day, focusDay = false) {
    if (!day) return;
    const month = monthStart(day);
    state.selectedDay = day;
    if (displayedMonth !== month) {
      model = deadlineMonth(cards, day);
      displayedMonth = month;
      monthHeading.textContent = calMonthFormat.format(new Date(month));
      previous.disabled = !monthStart(day, -1);
      next.disabled = !monthStart(day, 1);
      summary.textContent = `${monthHeading.textContent}. ${dueCount(model.count)} this month.`;
    }
    const today = dayKey(new Date());
    const rows = document.createDocumentFragment();
    let row, selectedButton;
    for (const [i, key] of model.slots.entries()) {
      if (i % 7 === 0) { row = node('tr'); rows.append(row); }
      const cell = node('td');
      row.append(cell);
      if (!key) continue;
      const due = model.byDay.get(key);
      const selected = key === day;
      const pick = node('button', 'cal-day');
      pick.type = 'button';
      pick.dataset.day = key;
      pick.tabIndex = selected ? 0 : -1;
      pick.setAttribute('aria-label', `${calFullFormat.format(new Date(key))}, ${dueCount(due.length)}`);
      pick.setAttribute('aria-pressed', String(selected));
      if (key === today) pick.setAttribute('aria-current', 'date');
      pick.append(node('span', 'day-number', Number(key.slice(8))));
      if (due.length) {
        const mark = node('span', 'day-mark');
        mark.setAttribute('aria-hidden', 'true');
        mark.append(node('span', 'day-subject', due.length === 1 ? due[0].title : dueCount(due.length)));
        pick.append(mark);
      }
      cell.append(pick);
      if (selected) selectedButton = pick;
    }
    tbody.replaceChildren(rows);
    dayHeading.textContent = calDayFormat.format(new Date(day));
    const due = model.byDay.get(day);
    if (due.length) {
      const list = node('ul', 'due-list');
      for (const card of due) {
        const li = node('li', 'deadline-row');
        const link = cardLink(card, 'deadline-link', '');
        link.append(node('span', 'deadline-title', card.title));
        if (!card.isTask && card.status === 'done') link.append(node('span', 'deadline-status', 'Done'));
        li.append(link);
        if (card.isTask) li.append(calendarTaskCheckbox(card));
        list.append(li);
      }
      agenda.replaceChildren(list);
    } else agenda.replaceChildren(node('p', 'cal-empty', 'Nothing due.'));
    if (focusDay) selectedButton.focus();
  }
  tbody.addEventListener('click', (e) => {
    const pick = e.target.closest('button[data-day]');
    if (pick) draw(pick.dataset.day, true);
  });
  tbody.addEventListener('keydown', (e) => {
    const pick = e.target.closest('button[data-day]');
    if (!pick || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (!Object.hasOwn(offsets, e.key)) return;
    e.preventDefault();
    draw(shiftDay(pick.dataset.day, offsets[e.key]), true);
  });
  draw(state.selectedDay || dayKey(new Date()));
  return cal;
}

// Real anchors keep copying, opening a new tab and browser history working normally.
function replaceCardURL(id, push = false, edit = false) {
  const url = new URL(location.href);
  if (state.view !== 'inbox') url.searchParams.set('view', state.view);
  else url.searchParams.delete('view');
  if (id && edit) url.searchParams.set('edit', '1'); else url.searchParams.delete('edit');
  if (id) url.searchParams.set('card', id);
  else url.searchParams.delete('card');
  if (url.href !== location.href) history[push ? 'pushState' : 'replaceState'](null, '', url);
}
let activeFlushSave = null;
function teardownDocEditor(flush = false) {
  syncEditorUnread = null;
  clearTimeout(activeSaveTimer);
  activeSaveTimer = null;
  const flusher = activeFlushSave;
  activeFlushSave = null;
  if (flush && flusher) flusher();
  if (activeEditor) {
    activeEditor.destroy();
    activeEditor = null;
  }
  const saveEl = $('doc-save-state');
  if (saveEl) {
    saveEl.textContent = '';
    saveEl.className = 'doc-save-state';
  }
}
function setDocSaveState(text, tone = '') {
  const el = $('doc-save-state');
  if (!el) return;
  el.textContent = text;
  el.className = `doc-save-state${tone ? ` is-${tone}` : ''}`;
}
function closeDialog() {
  ++sheetVersion;
  if (dialog.open) dialog.close();
  $('detail').replaceChildren();
  $('dialog-message').textContent = '';
}
function closeDoc(updateURL = true) {
  teardownDocEditor(true);
  ++sheetVersion;
  $('doc-view').hidden = true;
  $('doc-detail').replaceChildren();
  $('doc-message').textContent = '';
  if (state.owner) {
    $('workspace').hidden = false;
    syncFilterChips();
    render();
  }
  if (updateURL) replaceCardURL(state.view === 'inbox' && mail.opened ? mail.id : null);
  if (state.owner && document.activeElement === document.body) ($('letter-title') || $('workspace-title')).focus({ preventScroll: true });
}
function closeSheet(updateURL = true) {
  if (dialog.open) closeDialog();
  if (!$('doc-view').hidden) closeDoc(updateURL);
}
async function syncLocation(explicit = false) {
  if (!state.owner) return;
  const { href, searchParams } = new URL(location.href), id = searchParams.get('card');
  const requested = searchParams.get('view');
  const view = Object.hasOwn(views, requested) ? requested : 'inbox';
  clearReading();
  if (!$('doc-view').hidden) closeDoc(false);
  if (dialog.open) closeDialog();
  if (view !== state.view && view === 'activity') state.activityWatermark = readState.activitySeenAt || '';
  state.view = view;
  loadFiltersForView(view);
  const epoch = state.epoch;
  await refresh();
  if (!id || !state.owner || state.epoch !== epoch || location.href !== href) return;
  if (searchParams.get('edit') === '1' || view === 'archive') { openCard(id); return; }
  const card = state.cards.find(c => c.id === id && !c.archived);
  if (card && view === 'inbox') {
    if (!scopedMail().includes(card)) {
      state.project = 'all'; resetFilters(); syncProjectOptions();
    }
    selectLetter(card, { explicit, url: false });
  } else openCard(id);
}
window.addEventListener('popstate', () => { photoViewer.close(); syncLocation(); });
async function followCard(id) {
  if (!state.owner) return;
  if (dialog.open) closeDialog();
  if (!$('doc-view').hidden) closeDoc(false);
  const known = state.cards.find(c => c.id === id);
  if (state.view === 'archive' || known?.archived) {
    replaceCardURL(id, true, true); openCard(id); return;
  }
  // Indexes, internal Markdown links and stale search results can point outside the current filter.
  const needsFetch = !known || Boolean($('search').value.trim());
  const leavingView = state.view !== 'inbox';
  state.view = 'inbox';
  if (leavingView || !known || !scopedMail().includes(known)) {
    clearReading();
    state.project = 'all';
    $('search').value = '';
    resetFilters(); state.filters.unread = false; persistCurrentViewFilters();
    syncProjectOptions();
  }
  replaceCardURL(id, true);
  if (needsFetch) {
    const href = location.href;
    await refresh();
    if (!state.owner || location.href !== href) return;
  }
  const card = state.cards.find(c => c.id === id && !c.archived);
  if (card) selectLetter(card, { url: false });
  else openCard(id);
}
$('close').addEventListener('click', () => closeDialog());
dialog.addEventListener('cancel', (e) => {
  e.preventDefault();
  closeDialog();
});
document.addEventListener('click', (e) => {
  const a = e.target.closest('a[data-card]');
  if (!a || e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  e.preventDefault();
  if (!state.owner) return;
  followCard(a.dataset.card);
});
function sheet(title) {
  const heading = node('h2', '', title);
  heading.id = 'dialog-title';
  heading.tabIndex = -1;
  $('detail').replaceChildren(heading);
  $('dialog-message').textContent = '';
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  heading.focus();
  return heading;
}
function docSheet(title, { customHeader = false } = {}) {
  teardownDocEditor(true);
  if (dialog.open) closeDialog();
  $('doc-back-label').textContent = `Back to ${views[state.view] || 'Inbox'}`;
  $('doc-message').textContent = '';
  setDocSaveState('');
  $('account').open = false;
  $('workspace').hidden = true;
  $('doc-view').hidden = false;
  $('main').scrollTop = 0;
  if (customHeader) {
    $('doc-detail').replaceChildren();
    return null;
  }
  const heading = node('h1', '', title);
  heading.id = 'doc-title';
  heading.tabIndex = -1;
  $('doc-detail').replaceChildren(heading);
  heading.focus();
  return heading;
}
async function openCard(id) {
  const version = ++sheetVersion;
  docSheet('Opening card…');
  try {
    if (!idPattern.test(id)) throw new Error('This card link is not valid.');
    const { card } = await request(cardAPI(id));
    if (version === sheetVersion) showCard(card);
  } catch (error) {
    if (error === stale || version !== sheetVersion || !state.owner) return;
    docSheet('Card unavailable');
    $('doc-detail').append(
      node('p', 'intro', message(error)),
      button('Return to workspace', () => closeDoc(true)),
    );
  }
}
function linkTarget(value) {
  try {
    const url = new URL(value, location.origin),
      id = url.searchParams.get('card');
    return /^(?:https?:\/\/|\/\?)/i.test(value) &&
      url.origin === location.origin &&
      url.pathname === '/' &&
      !url.username &&
      !url.password &&
      id &&
      idPattern.test(id)
      ? id
      : null;
  } catch {
    return null;
  }
}
function safeExternalURL(value) {
  try {
    const u = new URL(value);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}
function appendInline(text, parent, opts = {}) {
  // Zero-innerHTML inline Markdown: `code`, ***bold italic***, **bold**, __bold__, ~~strike~~, *italic*, _italic_, ![alt](url), [label](url), [[card]], <url>, and bare URLs.
  const links = opts.links !== false;
  const depth = opts.depth || 0;
  if (depth > 6) {
    parent.append(text);
    return;
  }
  const childOpts = { links, depth: depth + 1 };
  const noLinkOpts = { links: false, depth: depth + 1 };
  const tokenRe =
    /\\([\\`*_{}[\]()#+\-.!~|])|`([^`\n]+)`|!\[([^\[\]\n]{0,200})\]\(((?:[^\s()]|\([^\s()]*\))+)\)|\[([^\[\]\n]{1,200})\]\(((?:[^\s()]|\([^\s()]*\))+)\)|\[\[(?:card:)?([a-zA-Z0-9_-]{1,128})(?:\|([^\[\]\n]{1,200}))?\]\]|<(https?:\/\/[^\s<>"']+)>|(https?:\/\/[^\s<>"'()[\]]+|(?<![\w/])\/\?card=[a-zA-Z0-9_-]+)|\*\*\*(?!\s)([^*\n]+?)(?<!\s)\*\*\*|(?<!\w)___(?!\s)([^_\n]+?)(?<!\s)___(?!\w)|\*\*(?!\s)((?:\*(?!\*)|[^*\n])+?)(?<!\s)\*\*|(?<!\w)__(?!\s)((?:_(?!_)|[^_\n])+?)(?<!\s)__(?!\w)|~~(?!\s)((?:~(?!~)|[^~\n])+?)(?<!\s)~~|\*(?!\s)([^*\n]+?)(?<!\s)\*|(?<!\w)_(?!\s)([^_\n]+?)(?<!\s)_(?!\w)/g;
  let last = 0;
  for (const m of text.matchAll(tokenRe)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    const raw = m[0];
    if (m[1] !== undefined) {
      parent.append(m[1]);
    } else if (m[2] !== undefined) {
      parent.append(node('code', '', m[2]));
    } else if (m[3] !== undefined && m[4] !== undefined) {
      if (m[3].trim()) parent.append(m[3].trim());
    } else if (m[5] !== undefined && m[6] !== undefined) {
      if (!links) {
        const span = node('span', 'preview-link');
        appendInline(m[5], span, noLinkOpts);
        parent.append(span);
      } else {
        const cid = linkTarget(m[6]);
        if (cid) {
          const a = cardLink({ id: cid }, '', '');
          appendInline(m[5], a, noLinkOpts);
          parent.append(a);
        } else {
          const ext = safeExternalURL(m[6]);
          if (ext) {
            const a = node('a');
            a.href = ext;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            appendInline(m[5], a, noLinkOpts);
            parent.append(a);
          } else {
            appendInline(m[5], parent, noLinkOpts);
          }
        }
      }
    } else if (m[7] !== undefined) {
      const cid = m[7];
      const label = m[8] || state.cards.find((c) => c.id === cid)?.title || cid;
      parent.append(links ? cardLink({ id: cid }, '', label) : node('span', 'preview-link', label));
    } else if (m[9] !== undefined) {
      const ext = safeExternalURL(m[9]);
      if (links && ext) {
        const a = node('a', '', m[9]);
        a.href = ext;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        parent.append(a);
      } else {
        parent.append(links ? raw : node('span', 'preview-link', m[9]));
      }
    } else if (m[10] !== undefined) {
      if (!links) {
        parent.append(raw);
      } else {
        const trimmed = raw.replace(/[.,;!]+$/, '');
        const trail = raw.slice(trimmed.length);
        const cid = linkTarget(trimmed);
        if (cid) {
          parent.append(cardLink({ id: cid }, '', trimmed));
          if (trail) parent.append(trail);
        } else {
          const ext = safeExternalURL(trimmed);
          if (ext) {
            const a = node('a', '', trimmed);
            a.href = ext;
            a.target = '_blank';
            a.rel = 'noopener noreferrer';
            parent.append(a);
            if (trail) parent.append(trail);
          } else {
            parent.append(raw);
          }
        }
      }
    } else if (m[11] !== undefined || m[12] !== undefined) {
      const strong = node('strong');
      const em = node('em');
      appendInline(m[11] ?? m[12], em, childOpts);
      strong.append(em);
      parent.append(strong);
    } else if (m[13] !== undefined || m[14] !== undefined) {
      const strong = node('strong');
      appendInline(m[13] ?? m[14], strong, childOpts);
      parent.append(strong);
    } else if (m[15] !== undefined) {
      const del = node('del');
      appendInline(m[15], del, childOpts);
      parent.append(del);
    } else if (m[16] !== undefined || m[17] !== undefined) {
      const em = node('em');
      appendInline(m[16] ?? m[17], em, childOpts);
      parent.append(em);
    } else {
      parent.append(raw);
    }
    last = m.index + raw.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}
function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}
function renderBody(text) {
  const container = node('div', 'md-body');
  if (!text || !text.trim()) {
    container.append(node('p', 'help', 'No notes on this card yet.'));
    return container;
  }
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let i = 0;
  const isSpecial = (line, idx) =>
    fenceRe.test(line) ||
    /^#{1,6}\s+\S/.test(line) ||
    /^>\s?/.test(line) ||
    hrRe.test(line) ||
    /^\s*[-*+]\s+/.test(line) ||
    /^\s*\d+\.\s+/.test(line) ||
    (line.includes('|') && idx + 1 < lines.length && tableSepRe.test(lines[idx + 1]));

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    // Fenced code block
    const fMatch = fenceRe.exec(line);
    if (fMatch) {
      const marker = fMatch[1];
      i++;
      const codeLines = [];
      while (i < lines.length && !lines[i].trim().startsWith(marker)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const pre = node('pre'),
        code = node('code', '', codeLines.join('\n'));
      pre.append(code);
      container.append(pre);
      continue;
    }
    // Horizontal rule
    if (hrRe.test(line)) {
      container.append(node('hr'));
      i++;
      continue;
    }
    // Heading (# -> h2 .. ###### -> h5)
    const hMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (hMatch) {
      const h = node(`h${Math.min(5, hMatch[1].length + 1)}`);
      appendInline(hMatch[2].trim(), h);
      container.append(h);
      i++;
      continue;
    }
    // Table (header | sep | rows)
    if (line.includes('|') && i + 1 < lines.length && tableSepRe.test(lines[i + 1])) {
      const wrap = node('div', 'md-table-wrap'),
        table = node('table'),
        thead = node('thead'),
        tbody = node('tbody');
      const headTr = node('tr');
      for (const cell of splitTableRow(line)) {
        const th = node('th');
        appendInline(cell, th);
        headTr.append(th);
      }
      thead.append(headTr);
      i += 2;
      while (i < lines.length && lines[i].trim() && lines[i].includes('|')) {
        const tr = node('tr');
        for (const cell of splitTableRow(lines[i])) {
          const td = node('td');
          appendInline(cell, td);
          tr.append(td);
        }
        tbody.append(tr);
        i++;
      }
      table.append(thead, tbody);
      wrap.append(table);
      container.append(wrap);
      continue;
    }
    // Blockquote
    if (/^>\s?/.test(line)) {
      const quote = node('blockquote');
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^>\s?/, ''));
        i++;
      }
      const p = node('p');
      qLines.forEach((ql, idx) => {
        if (idx > 0) p.append(document.createElement('br'));
        appendInline(ql, p);
      });
      quote.append(p);
      container.append(quote);
      continue;
    }
    // Unordered list (simple Markdown — no inline checkboxes)
    if (/^\s*[-*+]\s+/.test(line)) {
      const ul = node('ul');
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const li = node('li');
        appendInline(lines[i].replace(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/, ''), li);
        ul.append(li);
        i++;
      }
      container.append(ul);
      continue;
    }
    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = node('ol');
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = node('li');
        appendInline(lines[i].replace(/^\s*\d+\.\s+/, ''), li);
        ol.append(li);
        i++;
      }
      container.append(ol);
      continue;
    }
    // Paragraph
    const p = node('p');
    let firstLine = true;
    while (i < lines.length && lines[i].trim() && !isSpecial(lines[i], i)) {
      if (!firstLine) p.append(document.createElement('br'));
      appendInline(lines[i], p);
      firstLine = false;
      i++;
    }
    container.append(p);
  }
  return container;
}
function buildRichEditorWidget({
  initialMarkdown = '',
  editable = true,
  placeholder = 'Write simple Markdown notes… (## heading, **bold**, - list, > quote)',
  currentCardId = null,
  onChange,
  onSaveShortcut,
  onDoneEditing = null,
}) {
  const wrap = node('div', `rich-editor-wrap${editable ? ' is-editing' : ''}`);
  const dock = node('div', 'editor-toolbar-dock');
  dock.hidden = !editable;
  const toolbar = node('div', 'editor-toolbar');
  toolbar.setAttribute('role', 'toolbar');
  toolbar.setAttribute('aria-label', 'Formatting');
  const linkBar = node('div', 'editor-link-bar');
  linkBar.hidden = true;
  const host = node('div', 'editor-host');

  const toolButtons = new Map();
  let mode = ''; // '' | 'url' | 'card'
  let editor = null;

  const tools = [
    ['h2', 'H2', 'Heading 2'],
    ['h3', 'H3', 'Heading 3'],
    ['bold', 'B', 'Bold (Cmd+B)'],
    ['italic', 'I', 'Italic (Cmd+I)'],
    ['strike', 'S', 'Strikethrough'],
    ['code', '</>', 'Inline code'],
    ['blockquote', '“', 'Quote'],
    ['bulletList', '• List', 'Bullet list'],
    ['orderedList', '1. List', 'Numbered list'],
  ];

  for (const [cmd, label, title] of tools) {
    const b = node('button', `tool-btn tool-${cmd}`, label);
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.setAttribute('aria-pressed', 'false');
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', () => {
      editor?.exec(cmd);
      syncToolbar();
    });
    toolButtons.set(cmd, b);
    toolbar.append(b);
  }

  const sep = node('span', 'tool-sep');
  sep.setAttribute('aria-hidden', 'true');
  toolbar.append(sep);

  const linkBtn = node('button', 'tool-btn', 'Link');
  linkBtn.type = 'button';
  linkBtn.title = 'Insert or edit link';
  linkBtn.addEventListener('mousedown', (e) => e.preventDefault());
  linkBtn.addEventListener('click', () => {
    mode = mode === 'url' ? '' : 'url';
    renderLinkBar();
  });
  toolButtons.set('link', linkBtn);

  const cardLinkBtn = node('button', 'tool-btn', 'Link card');
  cardLinkBtn.type = 'button';
  cardLinkBtn.title = 'Link to another card';
  cardLinkBtn.addEventListener('mousedown', (e) => e.preventDefault());
  cardLinkBtn.addEventListener('click', () => {
    mode = mode === 'card' ? '' : 'card';
    renderLinkBar();
  });
  toolbar.append(linkBtn, cardLinkBtn);
  if (onDoneEditing) {
    const doneBtn = node('button', 'tool-btn tool-done', 'Done');
    doneBtn.type = 'button';
    doneBtn.title = 'Finish editing';
    doneBtn.addEventListener('mousedown', (e) => e.preventDefault());
    doneBtn.addEventListener('click', () => onDoneEditing());
    toolbar.append(doneBtn);
  }

  const openEditorHref = (href, cardId) => {
    if (cardId) {
      followCard(cardId);
      return;
    }
    const ext = safeExternalURL(href);
    if (ext) window.open(ext, '_blank', 'noopener,noreferrer');
  };

  const renderLinkBar = () => {
    linkBar.replaceChildren();
    if (!editor || !editor.isEditable()) {
      linkBar.hidden = true;
      return;
    }
    const active = editor.activeState();
    if (mode === 'url') {
      linkBar.hidden = false;
      const form = node('form', 'editor-link-form');
      const inp = node('input');
      inp.type = 'text';
      inp.placeholder = 'https://example.com or /?card=…';
      inp.value = active.linkHref || '';
      inp.setAttribute('aria-label', 'Link URL');
      const applyBtn = node('button', 'btn sm primary', 'Apply');
      applyBtn.type = 'submit';
      form.append(inp, applyBtn);
      if (active.link) {
        form.append(
          button('Unlink', () => {
            editor.exec('unsetLink');
            mode = '';
            renderLinkBar();
            syncToolbar();
          }, 'btn sm'),
        );
      }
      form.append(
        button('Cancel', () => {
          mode = '';
          renderLinkBar();
          editor.focus();
        }, 'btn sm ghost'),
      );
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const raw = inp.value.trim();
        if (!raw) {
          editor.exec('unsetLink');
          mode = '';
          renderLinkBar();
          return;
        }
        const normalized = safeHref(raw, location.origin) || safeHref(`https://${raw}`, location.origin);
        if (!normalized) {
          sheetMessage('Enter a valid https://, http://, or /?card= link.');
          return;
        }
        editor.exec('setLink', { href: normalized });
        mode = '';
        renderLinkBar();
        syncToolbar();
      });
      linkBar.append(form);
      inp.focus();
      inp.select();
      return;
    }
    if (mode === 'card') {
      linkBar.hidden = false;
      const picker = node('div', 'card-link-picker');
      const topRow = node('div', 'editor-link-form');
      const searchInp = node('input');
      searchInp.type = 'search';
      searchInp.placeholder = 'Search cards to link…';
      searchInp.setAttribute('aria-label', 'Search cards to link');
      topRow.append(
        searchInp,
        button('Close', () => {
          mode = '';
          renderLinkBar();
          editor.focus();
        }, 'btn sm ghost'),
      );
      const list = node('div', 'card-link-results');
      const renderChoices = () => {
        list.replaceChildren();
        const q = searchInp.value.trim().toLowerCase();
        const matches = state.cards
          .filter((c) => c.id !== currentCardId && !c.archived)
          .filter((c) => !q || c.title.toLowerCase().includes(q) || (c.project || '').toLowerCase().includes(q))
          .slice(0, 8);
        if (!matches.length) {
          list.append(node('p', 'help', 'No matching cards to link.'));
          return;
        }
        for (const c of matches) {
          const opt = button('', () => {
            editor.exec('insertCardLink', { id: c.id, title: c.title });
            mode = '';
            renderLinkBar();
            syncToolbar();
          }, 'card-link-choice');
          opt.append(node('span', 'card-link-choice-title', c.title));
          if (c.project) opt.append(node('span', 'pill project-tag', c.project));
          opt.append(badge(c.status));
          list.append(opt);
        }
      };
      searchInp.addEventListener('input', renderChoices);
      renderChoices();
      picker.append(topRow, list);
      linkBar.append(picker);
      searchInp.focus();
      return;
    }
    if (active.link && active.linkHref) {
      linkBar.hidden = false;
      const info = node('div', 'editor-link-preview');
      const targetCard = active.linkCardId ? state.cards.find((c) => c.id === active.linkCardId) : null;
      const destLabel = targetCard ? `Card: ${targetCard.title}` : active.linkHref;
      info.append(
        node('span', 'editor-link-dest', destLabel),
        button(active.linkCardId ? 'Open card' : 'Open link', () => openEditorHref(active.linkHref, active.linkCardId), 'btn sm'),
        button('Edit', () => {
          mode = 'url';
          renderLinkBar();
        }, 'btn sm ghost'),
        button('Unlink', () => {
          editor.exec('unsetLink');
          renderLinkBar();
          syncToolbar();
        }, 'btn sm ghost'),
      );
      linkBar.append(info);
      return;
    }
    linkBar.hidden = true;
  };

  const syncToolbar = () => {
    if (!editor) return;
    const active = editor.activeState();
    for (const [key, btn] of toolButtons.entries()) {
      const on = Boolean(active[key]);
      btn.classList.toggle('is-active', on);
      btn.setAttribute('aria-pressed', String(on));
    }
    if (!mode) renderLinkBar();
  };

  host.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a) return;
    if (!editor?.isEditable()) {
      if (a.dataset.cardLink && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        openEditorHref(a.getAttribute('href') || '', a.dataset.cardLink);
      }
      return;
    }
    if (e.metaKey || e.ctrlKey) {
      e.preventDefault();
      openEditorHref(a.getAttribute('href') || '', a.dataset.cardLink || '');
    }
  });

  editor = createMarkdownEditor({
    element: host,
    content: initialMarkdown || '',
    editable,
    placeholder,
    onUpdate: () => {
      syncToolbar();
      onChange?.();
    },
    onSelectionUpdate: () => syncToolbar(),
    onFocus: () => wrap.classList.add('is-focused'),
    onBlur: () => wrap.classList.remove('is-focused'),
    onSaveShortcut,
  });
  activeEditor = editor;
  syncToolbar();

  const setEditing = (next) => {
    const on = Boolean(next);
    editor.setEditable(on);
    dock.hidden = !on;
    wrap.classList.toggle('is-editing', on);
    if (!on) {
      mode = '';
      linkBar.hidden = true;
      wrap.classList.remove('is-focused');
    } else {
      syncToolbar();
    }
  };

  dock.append(toolbar, linkBar);
  wrap.append(dock, host);
  return { wrap, editor, setEditing };
}

function backlinksSection(card, version) {
  const section = node('section', 'backlinks-section');
  section.hidden = true;
  const head = node('div', 'backlinks-head');
  const titleWrap = node('div', 'backlinks-title');
  titleWrap.append(icon('backlink'), node('h3', '', 'Linked from'));
  const count = node('span', 'count', '');
  head.append(titleWrap, count);
  const list = node('div', 'backlinks-list');
  section.append(head, list);

  const load = async () => {
    try {
      const { backlinks } = await request(`${cardAPI(card.id)}/backlinks`);
      if (version !== sheetVersion) return;
      list.replaceChildren();
      if (!backlinks?.length) {
        section.hidden = true;
        return;
      }
      section.hidden = false;
      count.textContent = String(backlinks.length);
      for (const b of backlinks) {
        const item = node('article', 'backlink-item');
        const top = node('div', 'backlink-top');
        const pills = node('span', 'card-pills');
        if (b.project && b.project !== card.project) pills.append(node('span', 'pill project-tag', b.project));
        if (b.source === 'comment') pills.append(node('span', 'pill kind-note', 'Comment'));
        pills.append(badge(b.status));
        top.append(cardLink(b, 'backlink-link', b.title), pills);
        item.append(top);
        if (b.snippet) item.append(node('p', 'backlink-snippet', b.snippet));
        list.append(item);
      }
    } catch {
      // Keep hidden if backlinks cannot be loaded.
    }
  };
  load();
  return section;
}

function buildDatalists() {
  const projList = node('datalist');
  projList.id = 'project-suggestions';
  const projNames = new Set(state.projects.map((p) => p.name));
  for (const c of state.cards) if (c.project) projNames.add(c.project);
  for (const name of [...projNames].sort((a, b) => a.localeCompare(b))) {
    const opt = node('option');
    opt.value = name;
    projList.append(opt);
  }
  const agentList = node('datalist');
  agentList.id = 'agent-suggestions';
  const agentNames = new Set(['Owner', ...[...state.agents.values()].map((a) => a.name)]);
  for (const name of [...agentNames].sort((a, b) => a.localeCompare(b))) {
    const opt = node('option');
    opt.value = name;
    agentList.append(opt);
  }
  return [projList, agentList];
}

function syncCardInState(saved) {
  const idx = state.cards.findIndex((c) => c.id === saved.id);
  if (idx >= 0) state.cards[idx] = saved;
}

function showCard(initialCard) {
  const version = ++sheetVersion;
  let card = { ...initialCard };
  syncCardInState(card);

  docSheet(card.title, { customHeader: true });
  const detail = $('doc-detail');

  const topPills = node('div', 'detail-top');
  const renderTopPills = () => {
    topPills.replaceChildren();
    if (card.archived) topPills.append(node('span', 'pill archived-tag', 'Archived'));
    if (card.project) topPills.append(node('span', 'pill project-tag', card.project));
    if (card.assignee) topPills.append(node('span', 'pill assignee-tag', `@${card.assignee}`));
    topPills.append(
      badge(card.status),
      node('span', `pill ${card.isTask ? 'kind-task' : 'kind-note'}`, card.isTask ? 'Task' : 'Note'),
    );
    const tp = timePill(card);
    if (tp) topPills.append(tp);
  };
  renderTopPills();

  const titleInput = node('textarea', 'doc-title-input');
  titleInput.id = 'doc-title';
  titleInput.rows = 1;
  titleInput.maxLength = 200;
  titleInput.value = card.title;
  titleInput.readOnly = true;
  titleInput.placeholder = 'Untitled note';
  titleInput.setAttribute('aria-label', 'Card title');

  const meta = node('div', 'detail-meta');
  const renderMeta = () => {
    meta.replaceChildren();
    if (card.author) {
      const a = node('span');
      a.append(avatarBadge(card.author), card.author);
      meta.append(a);
    }
    meta.append(node('span', '', `Created ${displayDate(new Date(card.createdAt))}`));
    if (card.startingDate || card.endingDate) {
      const s = node('span');
      s.append(icon('calendar'), scheduleText(card));
      meta.append(s);
    }
  };
  renderMeta();

  const actions = node('div', 'button-row doc-actions');
  const propsPanel = node('form', 'doc-props-panel');
  propsPanel.hidden = true;

  const images = topImageSection(card, version);
  const backlinks = backlinksSection(card, version);
  const comments = commentSection(card, version);

  // Properties panel fields
  const propStatus = editorInput('select', 'prop-status');
  for (const [val, label] of Object.entries(statuses)) {
    const opt = node('option', '', label);
    opt.value = val;
    propStatus.append(opt);
  }
  propStatus.value = card.status;
  const propTypeWrap = node('label', 'check-label');
  const propTask = editorInput('input', 'prop-isTask');
  propTask.type = 'checkbox';
  propTask.checked = Boolean(card.isTask);
  propTypeWrap.append(propTask, 'This is a to-do');
  const propStart = editorInput('input', 'prop-start', card.startingDate);
  propStart.type = 'date';
  const propEnd = editorInput('input', 'prop-end', card.endingDate);
  propEnd.type = 'date';
  const syncLimits = () => {
    propEnd.min = propStart.value;
    propStart.max = propEnd.value;
  };
  syncLimits();
  propStart.addEventListener('input', syncLimits);
  propEnd.addEventListener('input', syncLimits);

  const propProject = editorInput('input', 'prop-project', card.project);
  propProject.maxLength = 60;
  propProject.placeholder = 'Optional project';
  propProject.setAttribute('list', 'project-suggestions');

  const propAssignee = editorInput('input', 'prop-assignee', card.assignee);
  propAssignee.maxLength = 60;
  propAssignee.placeholder = 'Optional (e.g. growth, Owner)';
  propAssignee.setAttribute('list', 'agent-suggestions');

  const propAuthor = editorInput('input', 'prop-author', card.author);
  propAuthor.maxLength = 60;
  propAuthor.placeholder = 'Optional author';

  const row1 = node('div', 'two-col');
  row1.append(field('Status', propStatus), propTypeWrap);
  const row2 = node('div', 'two-col');
  row2.append(field('Project', propProject), field('Assigned to', propAssignee));
  const row3 = node('div', 'two-col');
  row3.append(field('Start date (optional)', propStart), field('Due date (optional)', propEnd));
  const propActions = node('div', 'doc-props-actions');
  const savePropsBtn = node('button', 'btn sm primary', 'Save details');
  savePropsBtn.type = 'submit';
  propActions.append(button('Close', () => { propsPanel.hidden = true; }, 'btn sm ghost'), savePropsBtn);
  propsPanel.append(row1, row2, row3, field('Author', propAuthor), propActions, ...buildDatalists());

  let editing = false;
  let lastSavedTitle = card.title;
  let lastSavedBody = card.body || '';
  let inFlightSave = null;
  let queuedSave = false;

  const getDraft = () => ({
    title: titleInput.value.trim(),
    body: rich.editor.getMarkdown(),
  });

  const isDirty = () => {
    const d = getDraft();
    return (d.title && d.title !== lastSavedTitle) || d.body !== lastSavedBody;
  };

  const patchCardFields = async (patch, { quiet = false } = {}) => {
    const { card: saved } = await request(cardAPI(card.id), json('PATCH', patch));
    card = saved;
    markCardRead(saved);
    syncCardInState(saved);
    if (Object.hasOwn(patch, 'title')) lastSavedTitle = saved.title;
    if (Object.hasOwn(patch, 'body')) lastSavedBody = saved.body || '';
    if (version === sheetVersion) {
      propStatus.value = saved.status;
      propTask.checked = Boolean(saved.isTask);
      propStart.value = saved.startingDate || '';
      propEnd.value = saved.endingDate || '';
      propProject.value = saved.project || '';
      propAssignee.value = saved.assignee || '';
      propAuthor.value = saved.author || '';
      syncLimits();
      renderTopPills();
      renderMeta();
      renderActions();
      if (!quiet) sheetMessage('Saved.');
    }
    return saved;
  };

  const saveDraftNow = async ({ silent = false } = {}) => {
    clearTimeout(activeSaveTimer);
    activeSaveTimer = null;
    if (inFlightSave) {
      queuedSave = true;
      return inFlightSave;
    }
    const draft = getDraft();
    const edit = {};
    if (!draft.title) {
      if (!silent) {
        setDocSaveState('Title required', 'error');
        sheetMessage('Enter a title before saving.');
      }
      return;
    }
    if (draft.title !== lastSavedTitle) edit.title = draft.title;
    if (draft.body !== lastSavedBody) edit.body = draft.body;
    if (!Object.keys(edit).length) {
      setDocSaveState('Saved', 'saved');
      return;
    }
    if (edit.body && [...edit.body].length > 20000) {
      setDocSaveState('Too long', 'error');
      sheetMessage('Body exceeds the 20,000 character limit.');
      return;
    }
    setDocSaveState('Saving…', 'saving');
    inFlightSave = (async () => {
      try {
        await patchCardFields(edit, { quiet: true });
        if (version === sheetVersion) {
          setDocSaveState('Saved', 'saved');
          sheetMessage('');
        }
      } catch (error) {
        if (error !== stale && version === sheetVersion) {
          setDocSaveState('Save failed', 'error');
          sheetMessage(message(error));
        }
      } finally {
        inFlightSave = null;
        if (queuedSave && version === sheetVersion) {
          queuedSave = false;
          saveDraftNow({ silent: true });
        }
      }
    })();
    return inFlightSave;
  };

  const scheduleAutosave = () => {
    if (!isDirty()) return;
    setDocSaveState('Unsaved', 'dirty');
    clearTimeout(activeSaveTimer);
    activeSaveTimer = setTimeout(() => {
      if (version === sheetVersion) saveDraftNow({ silent: true });
    }, 1100);
  };

  const rich = buildRichEditorWidget({
    initialMarkdown: card.body || '',
    editable: false,
    currentCardId: card.id,
    onChange: scheduleAutosave,
    onSaveShortcut: () => saveDraftNow(),
    onDoneEditing: () => setEditingMode(false),
  });
  // Normalize initial saved body to match Tiptap's Markdown serialization so mere focus doesn't trigger a spurious save.
  lastSavedBody = rich.editor.getMarkdown();

  const setEditingMode = async (next) => {
    if (next === editing) return;
    if (next) {
      editing = true;
      titleInput.readOnly = false;
      rich.setEditing(true);
      renderActions();
      setDocSaveState('Editing', '');
      rich.editor.focus();
    } else {
      await saveDraftNow({ silent: true });
      if (version !== sheetVersion) return;
      editing = false;
      titleInput.readOnly = true;
      rich.setEditing(false);
      renderActions();
    }
  };

  activeFlushSave = async () => {
    // Snapshot before destroying the editor. Never race a second PATCH against its autosave.
    const draft = getDraft(), epoch = state.epoch;
    const pending = inFlightSave;
    if (pending) await pending;
    if (state.epoch !== epoch || !state.owner) return;
    const edit = {};
    if (draft.title && draft.title !== lastSavedTitle) edit.title = draft.title;
    if (draft.body !== lastSavedBody && [...draft.body].length <= 20000) edit.body = draft.body;
    try {
      if (Object.keys(edit).length) {
        const { card: saved } = await request(cardAPI(card.id), json('PATCH', edit));
        markCardRead(saved);
        syncCardInState(saved);
      }
      if ((pending || Object.keys(edit).length) && $('doc-view').hidden) render();
    } catch (error) { if (error !== stale) notify(`Could not save card: ${message(error)}`); }
  };

  titleInput.addEventListener('input', scheduleAutosave);
  titleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      rich.editor.focus();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveDraftNow();
    }
  });

  propsPanel.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (savePropsBtn.disabled) return;
    const nextValues = {
      status: propStatus.value,
      isTask: propTask.checked,
      startingDate: propStart.value || null,
      endingDate: propEnd.value || null,
      project: propProject.value.trim() || null,
      assignee: propAssignee.value.trim().replace(/^@+/, '') || null,
      author: propAuthor.value.trim() || null,
    };
    const edit = Object.fromEntries(Object.entries(nextValues).filter(([k, v]) => (card[k] ?? null) !== v));
    if (!Object.keys(edit).length) {
      propsPanel.hidden = true;
      return;
    }
    savePropsBtn.disabled = true;
    try {
      await patchCardFields(edit, { quiet: true });
      if (version === sheetVersion) {
        propsPanel.hidden = true;
        sheetMessage('Details updated.');
      }
      refresh();
    } catch (error) {
      if (error !== stale && version === sheetVersion) sheetMessage(message(error));
    } finally {
      if (version === sheetVersion) savePropsBtn.disabled = false;
    }
  });

  const statusAction = async (next) => {
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    try {
      await patchCardFields({ status: next }, { quiet: true });
      if (version === sheetVersion) sheetMessage(`Card marked ${statuses[next].toLowerCase()}.`);
      refresh();
    } catch (error) {
      if (error !== stale && version === sheetVersion) {
        sheetMessage(message(error));
        for (const b of actions.querySelectorAll('button')) b.disabled = false;
      }
    }
  };

  const archiveAction = async (archived) => {
    for (const b of actions.querySelectorAll('button')) b.disabled = true;
    try {
      await patchCardFields({ archived }, { quiet: true });
      if (version === sheetVersion) {
        if (archived) {
          closeDoc(true);
          notify('Card archived.');
        } else {
          sheetMessage('Card restored from archive.');
        }
      }
      refresh();
    } catch (error) {
      if (error !== stale && version === sheetVersion) {
        sheetMessage(message(error));
        for (const b of actions.querySelectorAll('button')) b.disabled = false;
      }
    }
  };

  const unreadAction = button('Mark unread', () => {
    if (unreadVersion(card) === null) return;
    markCardUnread(card);
    closeDoc(true);
    notify('Marked as unread.');
  }, 'btn');
  syncEditorUnread = () => { unreadAction.hidden = unreadVersion(card) === null; };
  const renderActions = () => {
    unreadAction.hidden = unreadVersion(card) === null;
    actions.replaceChildren();
    actions.append(
      button(
        editing ? 'Done editing' : 'Edit',
        () => setEditingMode(!editing),
        editing ? 'btn primary' : 'btn',
        editing ? 'check' : 'edit',
      ),
    );
    if (card.status !== 'done') actions.append(button('Mark done', () => statusAction('done'), 'btn', 'check'));
    if (card.status !== 'review') actions.append(button('Send to review', () => statusAction('review'), 'btn', 'review'));
    if (card.status === 'done') actions.append(button('Reopen', () => statusAction('open')));
    actions.append(
      button('Details', () => {
        propsPanel.hidden = !propsPanel.hidden;
        if (!propsPanel.hidden) propStatus.focus();
      }, 'btn'),
      button('Add image', () => images.toggleUpload(), 'btn', 'image'),
      unreadAction,
      button(card.archived ? 'Restore' : 'Archive', () => archiveAction(!card.archived), 'btn', 'archive'),
      button(
        'Copy link',
        async () => {
          const url = new URL(uri(card.id), location.origin).href;
          try {
            await navigator.clipboard.writeText(url);
            if (version === sheetVersion) sheetMessage('Card link copied.');
          } catch {
            if (version !== sheetVersion) return;
            let input = detail.querySelector('.copy-input');
            if (!input) {
              input = node('input', 'copy-input');
              input.readOnly = true;
              input.setAttribute('aria-label', 'Card link');
              actions.after(input);
            }
            input.value = url;
            input.focus();
            input.select();
            sheetMessage('Select and copy this card link.');
          }
        },
        'btn',
        'link',
      ),
    );
  };
  renderActions();

  detail.append(
    topPills,
    titleInput,
    meta,
    actions,
    propsPanel,
    images.uploadPanel,
    images.section,
    rich.wrap,
    backlinks,
    ...(comments ? [comments] : []),
  );
  setDocSaveState('');
}
function commentSection(card, version) {
  const section = node('section', 'comments-section'),
    head = node('div', 'comments-head'),
    count = node('span', 'count', card.commentCount ? String(card.commentCount) : ''),
    list = node('div', 'comment-list');
  head.append(node('h3', '', 'Comments'), count);
  const composer = node('form', 'comment-composer'),
    input = node('textarea', 'comment-input'),
    send = button('Add comment', () => {}, 'btn');
  input.rows = 2;
  input.maxLength = 10000;
  input.placeholder = 'Reply to this card…';
  input.setAttribute('aria-label', 'Add a comment');
  send.type = 'submit';
  composer.append(input, send);
  composer.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    send.disabled = true;
    try {
      await request(`${cardAPI(card.id)}/comments`, json('POST', { body: text }));
      input.value = '';
      await fetchComments();
      refresh();
    } catch (error) {
      if (error !== stale) list.append(node('p', 'error-text', message(error)));
    } finally {
      send.disabled = false;
    }
  });
  section.append(head, list, composer);

  let revision = 0;
  const fetchComments = async () => {
    const ticket = ++revision;
    list.replaceChildren(node('p', 'help', 'Loading comments…'));
    try {
      const { comments } = await request(`${cardAPI(card.id)}/comments`);
      if (version !== sheetVersion || ticket !== revision) return;
      count.textContent = comments.length ? String(comments.length) : '';
      list.replaceChildren();
      if (!comments.length) {
        list.append(node('p', 'help', 'No comments yet.'));
        return;
      }
      for (const c of comments) {
        const item = node('article', 'comment-item');
        const top = node('div', 'comment-top');
        const profile = state.agents.get(c.author.toLowerCase());
        top.append(avatarBadge(c.author, true), node('span', 'comment-author', c.author));
        if (profile?.role) top.append(node('span', 'comment-role', profile.role));
        const stamp = new Date(c.createdAt);
        top.append(node('span', 'comment-time', Number.isFinite(stamp.valueOf()) ? dateTimeFormat.format(stamp) : ''));
        const bodyEl = renderBody(c.body);
        bodyEl.classList.add('comment-body');
        item.append(top, bodyEl);
        list.append(item);
      }
    } catch (error) {
      if (error !== stale && version === sheetVersion && ticket === revision)
        list.replaceChildren(node('p', 'error-text', message(error)), button('Retry comments', fetchComments));
    }
  };
  fetchComments();
  return section;
}
function safeImageURL(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const u = new URL(value, location.origin);
    return /^https?:$/.test(u.protocol) &&
      u.origin === location.origin &&
      !u.pathname.startsWith('//') &&
      !u.username &&
      !u.password
      ? u.pathname + u.search
      : null;
  } catch {
    return null;
  }
}
function topImageSection(card, version) {
  const section = node('section', 'doc-images');
  section.hidden = true;
  const gallery = node('div', 'doc-gallery');
  section.append(gallery);

  const uploadPanel = node('div', 'upload-panel');
  uploadPanel.hidden = true;
  const captionInput = node('input');
  captionInput.type = 'text';
  captionInput.maxLength = 500;
  captionInput.placeholder = 'Optional caption for this image…';
  captionInput.setAttribute('aria-label', 'Image caption');
  const fileInput = node('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/png,image/jpeg,image/webp';
  fileInput.hidden = true;
  fileInput.multiple = true;
  const pickBtn = button('Choose image…', () => fileInput.click(), 'btn primary', 'image');
  const cancelBtn = button('Close', () => { uploadPanel.hidden = true; }, 'btn');
  const row = node('div', 'upload-row');
  row.append(captionInput, pickBtn, cancelBtn);
  uploadPanel.append(row, node('p', 'help', 'JPEG, PNG, or WebP · up to 3 MiB each'), fileInput);

  let revision = 0;
  const fetchImages = async () => {
    const ticket = ++revision;
    try {
      const { images } = await request(`${cardAPI(card.id)}/images`);
      if (version !== sheetVersion || ticket !== revision) return;
      gallery.replaceChildren();
      gallery.classList.toggle('single', images.length === 1);
      for (const item of images) {
        const url = safeImageURL(item.url);
        if (!url) continue;
        const figure = node('figure', 'doc-figure'),
          img = node('img');
        img.loading = 'lazy';
        img.alt = item.caption || item.name || 'Card attachment';
        img.addEventListener('error', () => {
          if (version === sheetVersion) {
            img.alt = `Image unavailable: ${item.name || 'attachment'}`;
            recheck();
          }
        });
        img.src = url;
        const zoom = imageZoomButton(img, url);

        const capBar = node('figcaption', 'doc-caption-bar');
        const capText = node(
          'span',
          `doc-caption-text${item.caption ? '' : ' fallback'}`,
          item.caption || item.name || '',
        );
        const editCapBtn = button(
          item.caption ? 'Edit caption' : 'Add caption',
          () => {
            const existing = figure.querySelector('.doc-caption-form');
            if (existing) { existing.remove(); return; }
            const form = node('form', 'doc-caption-form');
            const inp = node('input');
            inp.type = 'text';
            inp.maxLength = 500;
            inp.value = item.caption || '';
            inp.placeholder = 'Write a caption…';
            inp.setAttribute('aria-label', 'Edit image caption');
            const saveBtn = node('button', 'btn sm primary', 'Save');
            saveBtn.type = 'submit';
            form.append(inp, saveBtn, button('Cancel', () => form.remove(), 'btn sm'));
            figure.append(form);
            inp.focus();
            form.addEventListener('submit', async (e) => {
              e.preventDefault();
              if (saveBtn.disabled) return;
              saveBtn.disabled = true;
              try {
                const { image: updated } = await request(
                  `${cardAPI(card.id)}/images/${encodeURIComponent(item.id)}`,
                  json('PATCH', { caption: inp.value.trim() || null }),
                );
                if (version === sheetVersion) {
                  item.caption = updated.caption;
                  capText.textContent = updated.caption || item.name || '';
                  capText.className = `doc-caption-text${updated.caption ? '' : ' fallback'}`;
                  editCapBtn.textContent = updated.caption ? 'Edit caption' : 'Add caption';
                  img.alt = updated.caption || item.name || 'Card attachment';
                  zoom.setAttribute('aria-label', `Enlarge ${img.alt}`);
                  form.remove();
                  sheetMessage('Caption saved.');
                }
              } catch (error) {
                if (error !== stale && version === sheetVersion) {
                  saveBtn.disabled = false;
                  sheetMessage(message(error));
                }
              }
            });
          },
          'btn sm ghost',
        );
        const delImgBtn = button(
          'Delete',
          async () => {
            delImgBtn.disabled = true;
            delImgBtn.textContent = 'Deleting…';
            try {
              await request(`${cardAPI(card.id)}/images/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
              if (version === sheetVersion) {
                figure.remove();
                gallery.classList.toggle('single', gallery.childElementCount === 1);
                section.hidden = !gallery.hasChildNodes();
                sheetMessage('Image deleted.');
              }
            } catch (error) {
              if (error !== stale && version === sheetVersion) {
                delImgBtn.disabled = false;
                delImgBtn.textContent = 'Delete';
                sheetMessage(message(error));
              }
            }
          },
          'btn sm ghost danger-text',
        );
        delImgBtn.setAttribute('aria-label', `Delete ${item.caption || item.name || 'image'}`);
        const capActions = node('div', 'doc-caption-actions');
        capActions.append(editCapBtn, delImgBtn);
        capBar.append(capText, capActions);
        figure.append(zoom, capBar);
        gallery.append(figure);
      }
      section.hidden = !gallery.hasChildNodes();
    } catch (error) {
      if (error !== stale && version === sheetVersion && ticket === revision) {
        const msg = message(error);
        if (/not configured/i.test(msg)) {
          pickBtn.disabled = true;
          section.hidden = true;
        } else {
          section.hidden = false;
          gallery.replaceChildren(node('p', 'error-text', msg), button('Retry images', fetchImages));
        }
      }
    }
  };
  fileInput.addEventListener('change', async () => {
    const files = Array.from(fileInput.files);
    if (!files.length) return;
    pickBtn.disabled = true;
    const caption = captionInput.value.trim();
    let sent = 0;
    try {
      for (const file of files) {
        if (version !== sheetVersion) return;
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type))
          throw new Error('Choose a JPEG, PNG, or WebP image.');
        if (file.size > 3 * 1024 * 1024) throw new Error(`${file.name} is larger than 3 MiB.`);
        sheetMessage(`Uploading ${sent + 1} of ${files.length}…`);
        const headers = {
          'Content-Type': file.type || 'application/octet-stream',
          'x-filename': encodeURIComponent(file.name),
        };
        if (caption) headers['x-caption'] = encodeURIComponent(caption);
        await request(`${cardAPI(card.id)}/images`, { method: 'POST', headers, body: file });
        ++sent;
      }
      if (version === sheetVersion) {
        captionInput.value = '';
        uploadPanel.hidden = true;
        sheetMessage(`${sent === 1 ? 'Image' : `${sent} images`} attached.`);
      }
    } catch (error) {
      if (error !== stale && version === sheetVersion) sheetMessage(message(error));
    } finally {
      if (version === sheetVersion) {
        pickBtn.disabled = false;
        fileInput.value = '';
        if (sent) fetchImages();
      }
    }
  });
  fetchImages();
  return {
    section,
    uploadPanel,
    toggleUpload() {
      uploadPanel.hidden = !uploadPanel.hidden;
      if (!uploadPanel.hidden) captionInput.focus();
    },
  };
}
function field(label, input) {
  const wrap = node('div', 'field'),
    name = node('label', 'field-label', label);
  name.htmlFor = input.id;
  wrap.append(name, input);
  return wrap;
}
function editorInput(tag, name, value) {
  const input = node(tag);
  input.id = `edit-${name}`;
  input.name = name;
  input.value = value ?? '';
  return input;
}
function showAgentsManager(newTokenBanner = null) {
  const version = ++sheetVersion;
  sheet('Agents');
  const detail = $('detail');
  detail.append(
    node(
      'p',
      'help',
      'Create a dedicated token for each bot. Cards and comments created with a bot’s token are automatically attributed to that bot, and you can revoke any bot instantly.',
    ),
  );

  const bannerWrap = node('div');
  const renderBanner = (info) => {
    bannerWrap.replaceChildren();
    if (!info) return;
    const box = node('div', 'token-banner');
    box.append(
      node('p', 'token-banner-title', `Token created for ${info.agent.name} — copy it now (shown once):`),
    );
    const codeInput = node('input', 'token-code');
    codeInput.readOnly = true;
    codeInput.value = info.token;
    codeInput.setAttribute('aria-label', `${info.agent.name} bearer token`);
    const promptText = `Read ${location.origin}/agent.txt and use GLAMP_TOKEN=${info.token} to check GET ${location.origin}/api/cards?assignee=${encodeURIComponent(info.agent.name)}`;
    const row = node('div', 'button-row');
    row.append(
      button('Copy token', async () => {
        try {
          await navigator.clipboard.writeText(info.token);
          sheetMessage(`Copied token for ${info.agent.name}.`);
        } catch {
          codeInput.focus();
          codeInput.select();
          sheetMessage('Select and copy the token above.');
        }
      }, 'btn sm primary'),
      button('Copy agent instructions', async () => {
        try {
          await navigator.clipboard.writeText(promptText);
          sheetMessage(`Copied setup prompt for ${info.agent.name}.`);
        } catch {
          sheetMessage('Could not access clipboard.');
        }
      }, 'btn sm'),
    );
    box.append(codeInput, row);
    bannerWrap.append(box);
  };
  renderBanner(newTokenBanner);
  detail.append(bannerWrap);

  const form = node('form', 'agent-create-form'),
    fields = node('div', 'fields');
  const nameInput = editorInput('input', 'agent-name', '');
  nameInput.required = true;
  nameInput.maxLength = 60;
  nameInput.placeholder = 'e.g. growth, scout, planner';
  const roleInput = editorInput('input', 'agent-role', '');
  roleInput.maxLength = 120;
  roleInput.placeholder = 'Optional role (e.g. Growth & SEO)';
  const colorSelect = editorInput('select', 'agent-color');
  for (const c of agentColors) {
    const opt = node('option', '', c[0].toUpperCase() + c.slice(1));
    opt.value = c;
    colorSelect.append(opt);
  }
  colorSelect.value = 'teal';
  const topRow = node('div', 'two-col');
  topRow.append(field('Agent name', nameInput), field('Color', colorSelect));
  fields.append(topRow, field('Role (optional)', roleInput));
  const createBtn = node('button', 'btn primary', 'Add agent & create token');
  createBtn.type = 'submit';
  form.append(fields, createBtn);
  detail.append(form);

  const listWrap = node('div', 'agents-list');
  detail.append(listWrap);

  const loadAgents = async () => {
    listWrap.replaceChildren(node('p', 'help', 'Loading agents…'));
    try {
      const { agents } = await request('/api/agents');
      if (version !== sheetVersion) return;
      state.agents = new Map(agents.map((a) => [a.name.toLowerCase(), a]));
      syncAgentOptions();
      listWrap.replaceChildren();
      if (!agents.length) {
        listWrap.append(node('p', 'help', 'No agents yet. Create one above to generate its token.'));
        return;
      }
      for (const ag of agents) {
        const card = node('article', 'agent-row');
        const top = node('div', 'agent-row-top');
        const ident = node('div', 'agent-identity');
        const meta = node('div', 'agent-meta');
        const stats = [
          ag.role,
          `${ag.cardCount} cards`,
          `${ag.assignedCount || 0} assigned`,
          `${ag.commentCount} comments`,
        ].filter(Boolean).join(' · ');
        meta.append(node('span', 'agent-name', ag.name), node('span', 'agent-sub', stats));
        ident.append(avatarBadge(ag.name, true), meta);
        const actions = node('div', 'button-row');
        if (ag.name.toLowerCase() !== 'owner') {
          actions.append(
            button('New token', async () => {
              try {
                const res = await request('/api/agents/tokens', json('POST', { name: ag.name }));
                if (version === sheetVersion) {
                  renderBanner(res);
                  sheetMessage(`Generated a new token for ${ag.name}.`);
                  await loadAgents();
                }
              } catch (error) {
                if (error !== stale && version === sheetVersion) sheetMessage(message(error));
              }
            }, 'btn sm'),
          );
        }
        top.append(ident, actions);
        card.append(top);

        if (ag.tokens?.length) {
          const tokWrap = node('div', 'agent-tokens');
          for (const tok of ag.tokens) {
            const row = node('div', 'token-row');
            const left = node('span', 'row-inline');
            const used = tok.lastUsedAt
              ? `Last used ${dateTimeFormat.format(new Date(tok.lastUsedAt))}`
              : 'Never used yet';
            left.append(node('span', 'token-prefix', `${tok.prefix}…`), node('span', 'help', ` ${used}`));
            row.append(
              left,
              button('Revoke', async () => {
                try {
                  await request(`/api/agents/tokens/${encodeURIComponent(tok.id)}`, { method: 'DELETE' });
                  if (version === sheetVersion) {
                    sheetMessage(`Revoked token for ${ag.name}.`);
                    await loadAgents();
                  }
                } catch (error) {
                  if (error !== stale && version === sheetVersion) sheetMessage(message(error));
                }
              }, 'btn sm danger'),
            );
            tokWrap.append(row);
          }
          card.append(tokWrap);
        }
        listWrap.append(card);
      }
    } catch (error) {
      if (error !== stale && version === sheetVersion) {
        listWrap.replaceChildren(node('p', 'error-text', message(error)));
      }
    }
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = nameInput.value.trim();
    if (!name || createBtn.disabled) return;
    createBtn.disabled = true;
    sheetMessage('Creating agent token…');
    try {
      const payload = { name, color: colorSelect.value };
      if (roleInput.value.trim()) payload.role = roleInput.value.trim();
      const res = await request('/api/agents/tokens', json('POST', payload));
      if (version === sheetVersion) {
        nameInput.value = '';
        roleInput.value = '';
        renderBanner(res);
        sheetMessage(`Agent ${res.agent.name} is ready.`);
        await loadAgents();
      }
    } catch (error) {
      if (error !== stale && version === sheetVersion) sheetMessage(message(error));
    } finally {
      if (version === sheetVersion) createBtn.disabled = false;
    }
  });
  loadAgents();
}
function showNewProject() {
  const version = ++sheetVersion;
  sheet('New project');
  const form = node('form'),
    fields = node('div', 'fields');
  const nameInput = editorInput('input', 'project-name', '');
  nameInput.required = true;
  nameInput.maxLength = 60;
  nameInput.placeholder = 'e.g. Launch Plan, Personal, Mobile App';
  fields.append(field('Project name', nameInput));
  const buttons = node('div', 'form-bottom'),
    save = node('button', 'btn primary', 'Create project');
  save.type = 'submit';
  buttons.append(button('Cancel', () => closeDialog()), save);
  form.append(fields, buttons);
  $('detail').append(form);
  nameInput.focus();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = nameInput.value.trim();
    if (!name || save.disabled) return;
    save.disabled = true;
    sheetMessage('Creating project…');
    try {
      const { project } = await request('/api/projects', json('POST', { name }));
      if (version === sheetVersion) {
        state.project = project.name;
        closeDialog();
        notify(`Switched to ${project.name}.`);
      }
      refresh();
    } catch (error) {
      if (error !== stale && version === sheetVersion) {
        save.disabled = false;
        sheetMessage(message(error));
      }
    }
  });
}
function showEditor(card) {
  if (card) {
    showCard(card);
    return;
  }
  const version = ++sheetVersion;
  docSheet('New card', { customHeader: true });
  const form = node('form', 'new-doc-form'),
    fields = node('div', 'fields');

  const title = node('textarea', 'doc-title-input');
  title.id = 'doc-title';
  title.name = 'title';
  title.rows = 1;
  title.required = true;
  title.maxLength = 200;
  title.placeholder = 'Untitled note';
  title.setAttribute('aria-label', 'Card title');

  const submitCreate = () => form.requestSubmit();
  const rich = buildRichEditorWidget({
    initialMarkdown: '',
    placeholder: 'Write simple Markdown notes… (## heading, **bold**, - list, > quote)',
    onSaveShortcut: submitCreate,
  });

  title.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      rich.editor.focus();
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      submitCreate();
    }
  });

  const status = editorInput('select', 'status');
  for (const [value, label] of Object.entries(statuses)) {
    const opt = node('option', '', label);
    opt.value = value;
    status.append(opt);
  }
  status.value = 'open';
  const type = node('label', 'check-label'),
    isTask = editorInput('input', 'isTask');
  isTask.type = 'checkbox';
  isTask.checked = false;
  type.append(isTask, 'This is a to-do');
  const starting = editorInput('input', 'startingDate', '');
  starting.type = 'date';
  const ending = editorInput('input', 'endingDate', '');
  ending.type = 'date';
  const defaultProject =
    state.project !== 'all' && state.project !== '__unassigned__' ? state.project : '';
  const project = editorInput('input', 'project', defaultProject);
  project.maxLength = 60;
  project.placeholder = 'Optional (pick or type a new project)';
  project.setAttribute('list', 'project-suggestions');
  const assignee = editorInput('input', 'assignee', '');
  assignee.maxLength = 60;
  assignee.placeholder = 'Optional (e.g. growth, scout, Owner)';
  assignee.setAttribute('list', 'agent-suggestions');
  const author = editorInput('input', 'author', '');
  author.maxLength = 60;
  author.placeholder = 'Optional (e.g. Owner or agent name)';
  const limits = () => {
    ending.min = starting.value;
    starting.max = ending.value;
  };
  limits();
  starting.addEventListener('input', limits);
  ending.addEventListener('input', limits);

  const propsWrap = node('details', 'new-doc-props');
  const summary = node('summary', 'new-doc-props-toggle', 'Details (status, project, assignee, dates)');
  const propsInner = node('div', 'fields');
  const options = node('div', 'two-col');
  options.append(field('Status', status), type);
  const dates = node('div', 'two-col');
  dates.append(field('Start date (optional)', starting), field('Due date (optional)', ending));
  const routing = node('div', 'two-col');
  routing.append(field('Project (optional)', project), field('Assigned to (optional)', assignee));
  propsInner.append(options, routing, dates, field('Author (optional)', author), ...buildDatalists());
  propsWrap.append(summary, propsInner);

  fields.append(title, rich.wrap, propsWrap);
  const buttons = node('div', 'form-bottom'),
    save = node('button', 'btn primary', 'Create card');
  save.type = 'submit';
  buttons.append(button('Cancel', () => closeDoc(true)), save);
  form.append(fields, buttons);
  $('doc-detail').append(form);
  title.focus();
  title.addEventListener('input', () => title.setCustomValidity(''));

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (save.disabled) return;
    if (!title.value.trim()) {
      title.setCustomValidity('Enter a title.');
      title.reportValidity();
      return;
    }
    const bodyMd = rich.editor.getMarkdown();
    if ([...bodyMd].length > 20000) {
      sheetMessage('Body exceeds the 20,000 character limit.');
      return;
    }
    const values = {
      title: title.value.trim(),
      body: bodyMd,
      status: status.value,
      isTask: isTask.checked,
      startingDate: starting.value || null,
      endingDate: ending.value || null,
      project: project.value.trim() || null,
      assignee: assignee.value.trim().replace(/^@+/, '') || null,
      author: author.value.trim() || null,
    };
    save.disabled = true;
    setDocSaveState('Creating…', 'saving');
    try {
      const { card: saved } = await request('/api/cards', json('POST', values));
      markCardRead(saved);
      if (version === sheetVersion) {
        replaceCardURL(saved.id, true, true);
        showCard(saved);
        sheetMessage('Card created.');
      }
      refresh();
    } catch (error) {
      if (error !== stale && version === sheetVersion) {
        save.disabled = false;
        setDocSaveState('Error', 'error');
        sheetMessage(message(error));
      }
    }
  });
}
const phoneInbox = matchMedia('(max-width:819px)');
observeInboxFit($('inbox-scroll'), $('mail-list'));
installPullRefresh($('inbox-scroll'), {
  enabled: () => phoneInbox.matches && state.owner && state.view === 'inbox' && !mail.opened &&
    !$('workspace').hidden && !dialog.open && !$('account').open && (state.loaded || !!state.loadError),
  paint(phase, height) {
    const indicator = $('pull-indicator');
    indicator.dataset.phase = phase;
    indicator.style.setProperty('--pull-height', `${height}px`);
    if (phase === 'pulling' || phase === 'ready') indicator.style.setProperty('--pull-angle', `${height * 2.5}deg`);
  },
  async refresh() {
    const epoch = state.epoch;
    $('pull-status').textContent = 'Refreshing inbox…';
    const updated = await refresh({ keepInbox:true });
    $('pull-status').textContent = updated && epoch === state.epoch && state.view === 'inbox' ? 'Inbox refreshed.' : '';
  },
});
$('search').maxLength = 200;
syncInboxDay();
checkSession(true);
