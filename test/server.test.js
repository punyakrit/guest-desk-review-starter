import test from 'node:test';
import assert from 'node:assert/strict';
import { createStarterServer } from '../server.js';

async function fixture(t, options) {
  const server = createStarterServer(options);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options);
}

test('the starter serves its page, script, and fictional request inbox', async t => {
  const call = await fixture(t);
  assert.match(await (await call('/')).text(), /Small requests/);
  assert.match((await call('/app.js')).headers.get('content-type'), /javascript/);
  const response = await call('/api/requests');
  assert.equal(response.status, 200);
  const { requests } = await response.json();
  assert.equal(requests.length, 6);
  assert.equal(requests.filter(item => item.status === 'open').length, 5);
});

test('handling a request is reflected by the next read and is safe to repeat', async t => {
  const call = await fixture(t);
  for (let i = 0; i < 2; i++) {
    const response = await call('/api/requests/GD-103', { method: 'PATCH', body: JSON.stringify({ status: 'resolved' }) });
    assert.equal(response.status, 200);
  }
  assert.equal((await (await call('/api/requests')).json()).requests.find(item => item.id === 'GD-103').status, 'resolved');
  const other = await fixture(t);
  assert.equal((await (await other('/api/requests')).json()).requests.find(item => item.id === 'GD-103').status, 'open');
});

test('invalid updates and unknown paths do not mutate the inbox or expose source', async t => {
  const call = await fixture(t);
  for (const body of ['null', '{}', 'not-json', '{"status":"missing"}']) assert.equal((await call('/api/requests/GD-103', { method: 'PATCH', body })).status, 400);
  assert.equal((await call('/api/requests/GD-999', { method: 'PATCH', body: '{"status":"resolved"}' })).status, 404);
  assert.equal((await call('/server.js')).status, 404);
  assert.equal((await call('/package.json')).status, 404);
  assert.equal((await call('/api/requests/GD-103', { method: 'PATCH', body: ' '.repeat(4097) })).status, 413);
});

test('an empty inbox remains a successful response', async t => {
  const call = await fixture(t, { requests: [] });
  assert.deepEqual(await (await call('/api/requests')).json(), { requests: [] });
});

// Next-request fixtures never list the expected winner first, so returning the first record cannot pass.
const guestRequest = (id, urgency, createdAt, status = 'open') => ({ id, guest: 'Test', room: '100', title: `Request ${id}`, detail: 'Fictional test request.', urgency, status, createdAt });

async function nextRequest(call) {
  const response = await call('/api/next-request');
  assert.equal(response.status, 200);
  return response.json();
}

async function markHandled(call, id) {
  assert.equal((await call(`/api/requests/${id}`, { method: 'PATCH', body: '{"status":"resolved"}' })).status, 200);
}

test('next-request skips resolved requests, even one that would win every rule', async t => {
  const call = await fixture(t, { requests: [
    guestRequest('GD-300', 'low', '2026-11-03T09:00:00Z'),
    guestRequest('GD-001', 'urgent', '2026-11-01T00:00:00Z', 'resolved'),
  ] });
  assert.equal((await nextRequest(call)).request.id, 'GD-300');

  const seeded = await fixture(t);
  assert.equal((await nextRequest(seeded)).request.id, 'GD-103'); // GD-104 is older and urgent, but already resolved
  await markHandled(seeded, 'GD-103');
  const { request } = await nextRequest(seeded);
  assert.equal(request.id, 'GD-105');
  assert.equal(request.status, 'open');
});

test('next-request ranks urgent, then normal, then low, ahead of age', async t => {
  const low = guestRequest('GD-201', 'low', '2026-11-01T08:00:00Z');
  const normal = guestRequest('GD-202', 'normal', '2026-11-02T08:00:00Z');
  const urgent = guestRequest('GD-203', 'urgent', '2026-11-03T08:00:00Z');
  assert.equal((await nextRequest(await fixture(t, { requests: [low, normal, urgent] }))).request.id, 'GD-203');
  const result = await nextRequest(await fixture(t, { requests: [low, normal] }));
  assert.equal(result.request.id, 'GD-202');
  assert.match(result.reason, /No urgent requests are open/);
});

test('next-request picks the oldest request within one urgency', async t => {
  const call = await fixture(t, { requests: [
    guestRequest('GD-401', 'normal', '2026-11-03T09:00:00Z'),
    guestRequest('GD-402', 'normal', '2026-11-03T08:00:00Z'),
  ] });
  const { request, reason } = await nextRequest(call);
  assert.equal(request.id, 'GD-402'); // older wins even with the higher ID
  assert.match(reason, /Oldest of 2 open normal requests/);
});

test('next-request breaks an exact time tie by ascending ID', async t => {
  const call = await fixture(t, { requests: [
    guestRequest('GD-502', 'urgent', '2026-11-03T08:30:00Z'),
    guestRequest('GD-501', 'urgent', '2026-11-03T08:30:00Z'),
  ] });
  const { request, reason } = await nextRequest(call);
  assert.equal(request.id, 'GD-501');
  assert.match(reason, /GD-502 arrived at the same time/);
});

test('next-request returns request null with a reason when nothing is open', async t => {
  const emptyQueue = { request: null, reason: 'No open requests remain.' };
  assert.deepEqual(await nextRequest(await fixture(t, { requests: [] })), emptyQueue);
  const call = await fixture(t);
  for (let i = 0; i < 5; i++) await markHandled(call, (await nextRequest(call)).request.id);
  assert.deepEqual(await nextRequest(call), emptyQueue);
});

// GD-601 wins every ordering rule, so the pick shows whether its snoozeUntil made the server skip it.
async function pickWithSnooze(t, snoozeUntil) {
  const snoozable = guestRequest('GD-601', 'urgent', '2026-11-03T08:00:00Z');
  if (snoozeUntil !== undefined) snoozable.snoozeUntil = snoozeUntil;
  return nextRequest(await fixture(t, { requests: [guestRequest('GD-602', 'normal', '2026-11-03T09:00:00Z'), snoozable] }));
}

test('next-request skips a request snoozed until a valid ISO time in the future', async t => {
  const inAMinute = new Date(Date.now() + 60_000).toISOString();
  for (const value of [inAMinute, '2999-01-01T00:00:00Z', '2999-01-01T00:00Z', '2999-01-01T00:00:00.500+05:30', '2999-01-01T00:00:00-08:00']) {
    const { request, reason } = await pickWithSnooze(t, value);
    assert.equal(request.id, 'GD-602', `snoozeUntil ${value} should skip GD-601`);
    assert.match(reason, /Not counting 1 snoozed request\./);
  }
});

test('next-request does not skip a request whose snoozeUntil is missing, invalid or past', async t => {
  const aMinuteAgo = new Date(Date.now() - 60_000).toISOString();
  for (const [value, why] of [
    [undefined, 'missing'], [null, 'null'], ['', 'empty'], [12345, 'a number'], ['tomorrow', 'not a date'],
    [aMinuteAgo, 'a minute ago'], ['2000-01-01T00:00:00Z', 'long past'],
    ['2999-01-01', 'a date with no time'], ['2999-01-01T00:00:00', 'no time zone'],
    ['Jan 1 2999 00:00 GMT', 'not ISO format'], ['2999-02-30T00:00:00Z', 'a day that does not exist'],
  ]) {
    const { request, reason } = await pickWithSnooze(t, value);
    assert.equal(request.id, 'GD-601', `snoozeUntil ${JSON.stringify(value)} (${why}) should not skip GD-601`);
    assert.doesNotMatch(reason, /snoozed/);
  }
});

test('snoozeUntil keeps the resolved rule and the order of the remaining requests', async t => {
  const call = await fixture(t, { requests: [
    guestRequest('GD-804', 'low', '2026-11-03T06:00:00Z'),
    guestRequest('GD-803', 'normal', '2026-11-03T09:00:00Z'),
    guestRequest('GD-802', 'normal', '2026-11-03T08:00:00Z'),
    { ...guestRequest('GD-801', 'urgent', '2026-11-03T07:00:00Z'), snoozeUntil: '2999-01-01T00:00:00Z' },
    { ...guestRequest('GD-800', 'urgent', '2026-11-03T05:00:00Z', 'resolved'), snoozeUntil: '2000-01-01T00:00:00Z' },
  ] });
  const order = [];
  for (let i = 0; i < 5; i++) {
    const { request } = await nextRequest(call);
    if (!request) break;
    order.push(request.id);
    await markHandled(call, request.id);
  }
  assert.deepEqual(order, ['GD-802', 'GD-803', 'GD-804']);
});

test('next-request returns request null with a reason when every open request is snoozed', async t => {
  const call = await fixture(t, { requests: [
    { ...guestRequest('GD-901', 'urgent', '2026-11-03T08:00:00Z'), snoozeUntil: '2999-01-01T00:00:00Z' },
    { ...guestRequest('GD-902', 'low', '2026-11-03T09:00:00Z'), snoozeUntil: '2999-01-01T00:00:00Z' },
    guestRequest('GD-903', 'normal', '2026-11-03T07:00:00Z', 'resolved'),
  ] });
  assert.deepEqual(await nextRequest(call), { request: null, reason: 'No open requests are ready; 2 snoozed requests skipped.' });
});

const patch = (call, id, body) => call(`/api/requests/${id}`, { method: 'PATCH', body: JSON.stringify(body) });
const stored = async (call, id) => (await (await call('/api/requests')).json()).requests.find(item => item.id === id);

test('PATCH can snooze a request, which next-request then skips, and null clears the snooze', async t => {
  const call = await fixture(t);
  const response = await patch(call, 'GD-103', { snoozeUntil: '2999-01-01T00:00:00Z' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).request.snoozeUntil, '2999-01-01T00:00:00Z');
  assert.equal((await stored(call, 'GD-103')).status, 'open');
  assert.equal((await nextRequest(call)).request.id, 'GD-105');

  assert.equal((await patch(call, 'GD-103', { snoozeUntil: null })).status, 200);
  assert.equal('snoozeUntil' in await stored(call, 'GD-103'), false);
  assert.equal((await nextRequest(call)).request.id, 'GD-103');
});

test('PATCH can change status and snoozeUntil together', async t => {
  const call = await fixture(t);
  assert.equal((await patch(call, 'GD-104', { status: 'open', snoozeUntil: '2999-01-01T00:00:00+05:30' })).status, 200);
  const record = await stored(call, 'GD-104');
  assert.equal(record.status, 'open');
  assert.equal(record.snoozeUntil, '2999-01-01T00:00:00+05:30');
  assert.equal((await nextRequest(call)).request.id, 'GD-103'); // GD-104 is open again but snoozed
});

test('PATCH rejects an invalid snoozeUntil and changes nothing', async t => {
  const call = await fixture(t);
  for (const snoozeUntil of ['tomorrow', '', 12345, '2999-01-01', '2999-01-01T00:00:00', '2999-02-30T00:00:00Z', 'Jan 1 2999 00:00 GMT']) {
    const response = await patch(call, 'GD-103', { status: 'resolved', snoozeUntil });
    assert.equal(response.status, 400, `snoozeUntil ${JSON.stringify(snoozeUntil)} should be rejected`);
    assert.match((await response.json()).error, /snoozeUntil must be an ISO date-time/);
  }
  const record = await stored(call, 'GD-103');
  assert.equal(record.status, 'open');
  assert.equal('snoozeUntil' in record, false);
});
