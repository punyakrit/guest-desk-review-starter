const $ = id => document.getElementById(id);
let filter = 'open', records = [], busy = false, recommendation = null;

function text(tag, value, className) {
  const element = document.createElement(tag);
  element.textContent = value;
  if (className) element.className = className;
  return element;
}

// Same rule as isSnoozed in server.js (keep the two in step): an open request is snoozed only by a full
// ISO date-time with a time zone, on a date that exists, that is still in the future. Returns that time or null.
const isoDateTime = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
function snoozedUntil({ status, snoozeUntil: value }) {
  const snoozed = status === 'open' && typeof value === 'string' && isoDateTime.test(value)
    && new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().startsWith(value.slice(0, 10))
    && Date.parse(value) > Date.now();
  return snoozed ? new Date(value) : null;
}
const utc = date => `${date.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })} UTC`;

// Snooze controls for an open request: a length and a Snooze button, or Unsnooze if it is snoozed now.
// Both send the change through PATCH /api/requests/:id, like Mark handled.
const snoozeLengths = [[1, '1 minute'], [15, '15 minutes'], [60, '1 hour'], [240, '4 hours']];
function snoozeControls(item) {
  if (item.status !== 'open') return [];
  const button = (label, onClick) => {
    const element = text('button', label, 'quiet');
    element.type = 'button'; element.disabled = busy; element.setAttribute('aria-label', `${label}: ${item.title}`);
    element.addEventListener('click', onClick);
    return element;
  };
  if (snoozedUntil(item)) return [button('Unsnooze', () => update(item, { snoozeUntil: null }, 'Snooze removed.'))];
  const select = document.createElement('select');
  select.disabled = busy; select.setAttribute('aria-label', `Snooze length: ${item.title}`);
  for (const [minutes, label] of snoozeLengths) {
    const option = text('option', label);
    option.value = String(minutes); option.selected = minutes === 15;
    select.append(option);
  }
  return [select, button('Snooze', () => {
    const until = new Date(Date.now() + Number(select.value) * 60_000);
    void update(item, { snoozeUntil: until.toISOString() }, `Request snoozed until ${utc(until)}.`);
  })];
}

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, signal: AbortSignal.timeout(8000), headers: { 'Content-Type': 'application/json', ...options.headers } });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || 'The request could not be completed.');
  return body;
}

function render() {
  const shown = records.filter(item => filter === 'all' || item.status === filter);
  $('requests').replaceChildren(...shown.map(item => {
    const card = document.createElement('article'); card.className = 'request';
    const body = document.createElement('div');
    body.append(text('h3', item.title), text('p', item.detail));
    const meta = text('p', '', 'meta');
    meta.append(text('span', `${item.guest} · Room ${item.room}`), text('span', item.urgency, `pill ${item.urgency}`));
    if (item.status === 'resolved') meta.append(text('span', 'Handled', 'pill resolved'));
    const until = snoozedUntil(item);
    if (until) meta.append(text('span', `Snoozed until ${utc(until)}`, 'pill snoozed'));
    meta.append(text('time', new Date(item.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }) + ' UTC'));
    body.append(meta);
    const button = text('button', item.status === 'open' ? 'Mark handled' : 'Reopen', 'handle');
    button.type = 'button'; button.disabled = busy; button.setAttribute('aria-label', `${button.textContent}: ${item.title}`);
    button.addEventListener('click', () => update(item));
    const snooze = document.createElement('div'); snooze.className = 'snooze';
    snooze.append(...snoozeControls(item));
    const actions = document.createElement('div'); actions.className = 'actions';
    actions.append(button, snooze);
    card.append(text('span', item.guest[0], 'guest-icon'), body, actions);
    return card;
  }));
  const open = records.filter(item => item.status === 'open').length;
  const snoozed = records.filter(snoozedUntil).length;
  $('open-count').textContent = `${open} open${snoozed ? ` · ${snoozed} snoozed` : ''}`; $('nav-count').textContent = open;
  $('empty').hidden = busy || !$('error').hidden || shown.length > 0;
  $('empty').textContent = filter === 'resolved' ? 'Handled requests will appear here.' : 'All caught up. Your guests are in good hands.';
  $('refresh').disabled = busy;
  $('handle-next').disabled = busy;
  for (const control of $('next-snooze').children) control.disabled = busy;
  for (const button of document.querySelectorAll('[data-filter]')) button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
}

function showError(error) {
  $('error').textContent = error.name === 'TimeoutError' ? 'The request took too long. Refresh the inbox to check its current state.' : error instanceof TypeError ? 'We could not reach the inbox. Check your connection, then refresh.' : error.message;
  $('error').hidden = false;
}

async function load() {
  if (busy) return;
  busy = true; $('status').textContent = 'Refreshing your inbox…'; $('error').hidden = true; render();
  try { records = (await api('/api/requests')).requests; }
  catch (error) { showError(error); }
  // The recommendation loads even if the inbox failed, so its card never stays on "Finding…".
  finally { await loadRecommendation(); busy = false; $('status').textContent = ''; render(); }
}

// With no change given, toggles the request between open and handled.
async function update(item, change = { status: item.status === 'open' ? 'resolved' : 'open' }, done = item.status === 'open' ? 'Request marked handled.' : 'Request reopened.') {
  if (busy) return;
  busy = true; $('error').hidden = true; $('status').textContent = ''; render();
  try {
    await api(`/api/requests/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: JSON.stringify(change) });
    records = (await api('/api/requests')).requests;
    await loadRecommendation();
    $('status').textContent = done;
  } catch (error) { showError(error); }
  finally { busy = false; render(); }
}

for (const button of document.querySelectorAll('[data-filter]')) button.addEventListener('click', () => { filter = button.dataset.filter; render(); });
$('refresh').addEventListener('click', load);
void load();

async function loadRecommendation() {
  $('next-status').textContent = 'Finding the next request…';
  $('next-meta').replaceChildren();
  $('next-snooze').replaceChildren();
  $('next-reason').textContent = '';
  $('next-error').hidden = true;
  $('handle-next').hidden = true;
  recommendation = null;
  try {
    const result = await api('/api/next-request');
    recommendation = result.request;
    $('next-status').textContent = recommendation ? recommendation.title : records.some(snoozedUntil) ? 'Nothing ready right now.' : 'All caught up.';
    if (recommendation) $('next-meta').replaceChildren(text('span', `${recommendation.guest} · Room ${recommendation.room}`), text('span', recommendation.urgency, `pill ${recommendation.urgency}`));
    $('next-reason').textContent = result.reason;
    $('handle-next').hidden = !recommendation;
    if (recommendation) $('next-snooze').replaceChildren(...snoozeControls(recommendation));
  } catch (error) {
    $('next-status').textContent = 'Recommendation unavailable.';
    $('next-error').textContent = error.message;
    $('next-error').hidden = false;
  }
}
$('handle-next').addEventListener('click', () => {
  if (recommendation && !busy) void update({ ...recommendation, status: 'open' });
});
