import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const seed = JSON.parse(readFileSync(new URL('./requests.json', import.meta.url), 'utf8'));
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/app.js', ['app.js', 'application/javascript; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
]);

function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size <= 4096) chunks.push(chunk);
  }
  if (size > 4096) throw Object.assign(new Error('Request is too large.'), { status: 413 });
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw Object.assign(new Error('Send a JSON object.'), { status: 400 }); }
}

// snoozeUntil hides a request only when it is a full ISO date-time with a time zone (Z or ±hh:mm) still in the future.
// Date.parse alone also accepts other formats, reads times without a zone as server-local, and rolls 30 Feb into March.
const isoDateTime = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
function isIsoDateTime(value) {
  return typeof value === 'string' && isoDateTime.test(value)
    && new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().startsWith(value.slice(0, 10));
}
function isSnoozed({ snoozeUntil: value }, now) {
  return isIsoDateTime(value) && Date.parse(value) > now;
}

// A new server starts with independent fictional records. A browser reload keeps changes;
// restarting the process resets them. The exercise does not need a database or credentials.
export function createStarterServer({ requests = seed } = {}) {
  const records = structuredClone(requests);
  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    try {
      const { pathname } = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && files.has(pathname)) {
        const [file, type] = files.get(pathname);
        res.writeHead(200, { 'Content-Type': type });
        return res.end(readFileSync(new URL(`./public/${file}`, import.meta.url)));
      }
      if (req.method === 'GET' && pathname === '/api/next-request') {
        const rank = { urgent: 0, normal: 1, low: 2 };
        const now = Date.now();
        const open = records.filter(item => item.status === 'open');
        const ready = open.filter(item => !isSnoozed(item, now)).toSorted((a, b) => rank[a.urgency] - rank[b.urgency]
          || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
        const [request = null, runnerUp] = ready;
        const snoozed = open.length - ready.length;
        const snoozedText = `${snoozed} snoozed request${snoozed === 1 ? '' : 's'}`;
        let reason = snoozed ? `No open requests are ready; ${snoozedText} skipped.` : 'No open requests remain.';
        if (request) {
          const peers = ready.filter(item => item.urgency === request.urgency).length;
          const higher = Object.keys(rank).filter(urgency => rank[urgency] < rank[request.urgency]);
          reason = peers === 1 ? `The only open ${request.urgency} request.` : `Oldest of ${peers} open ${request.urgency} requests.`;
          if (higher.length) reason += ` No ${higher.join(' or ')} requests are open.`;
          if (runnerUp?.urgency === request.urgency && runnerUp.createdAt === request.createdAt) reason += ` ${runnerUp.id} arrived at the same time; the lower ID goes first.`;
          if (snoozed) reason += ` Not counting ${snoozedText}.`;
        }
        return json(res, 200, { request, reason });
      }
      if (req.method === 'GET' && pathname === '/api/requests') {
        return json(res, 200, { requests: records.toSorted((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)) });
      }
      const match = pathname.match(/^\/api\/requests\/([A-Z0-9-]+)$/);
      if (req.method === 'PATCH' && match) {
        const record = records.find(item => item.id === match[1]);
        if (!record) return json(res, 404, { error: 'Request not found.' });
        const body = await readBody(req);
        // A body may change status, snoozeUntil (null clears it) or both. Everything is checked before anything changes.
        if (!body || typeof body !== 'object' || Array.isArray(body) || !('status' in body || 'snoozeUntil' in body)) return json(res, 400, { error: 'Send a status, a snoozeUntil, or both.' });
        if ('status' in body && !['open', 'resolved'].includes(body.status)) return json(res, 400, { error: 'Status must be open or resolved.' });
        if ('snoozeUntil' in body && body.snoozeUntil !== null && !isIsoDateTime(body.snoozeUntil)) return json(res, 400, { error: 'snoozeUntil must be an ISO date-time with a time zone, such as 2026-12-05T10:00:00Z, or null.' });
        if ('status' in body) record.status = body.status;
        if (body.snoozeUntil === null) delete record.snoozeUntil;
        else if ('snoozeUntil' in body) record.snoozeUntil = body.snoozeUntil;
        return json(res, 200, { request: record });
      }
      return json(res, 404, { error: 'This route is not available.' });
    } catch (error) {
      json(res, error.status || 500, { error: error.status ? error.message : 'The request could not be completed.' });
    }
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const port = Number(process.env.PORT || 43211);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
  createStarterServer().listen(port, '127.0.0.1', () => console.log(`Guest desk: http://127.0.0.1:${port}`));
}
