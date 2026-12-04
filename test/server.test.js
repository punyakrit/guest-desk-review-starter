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
