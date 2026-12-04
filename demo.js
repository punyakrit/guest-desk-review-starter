// Starts the guest desk with fictional sample data that shows snoozeUntil in action.
// requests.json stays unchanged; snooze times are set relative to when this script starts.
import { readFileSync } from 'node:fs';
import { createStarterServer } from './server.js';

const seed = JSON.parse(readFileSync(new URL('./requests.json', import.meta.url), 'utf8'));
const fromNow = minutes => new Date(Date.now() + minutes * 60_000).toISOString();
const snoozes = {
  'GD-103': [fromNow(5), 'urgent, snoozed for 5 minutes: skipped, then back after a refresh'],
  'GD-102': [fromNow(60), 'normal, snoozed for an hour: skipped'],
  'GD-106': [fromNow(-30), 'snooze ended 30 minutes ago: not skipped'],
  'GD-101': ['tomorrow', 'not a valid ISO time: not skipped'],
};
const requests = seed.map(item => item.id in snoozes ? { ...item, snoozeUntil: snoozes[item.id][0] } : item);

const port = Number(process.env.PORT || 43212);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be between 1 and 65535.');
createStarterServer({ requests }).listen(port, '127.0.0.1', () => {
  console.log(`Guest desk demo: http://127.0.0.1:${port}`);
  for (const [id, [value, note]] of Object.entries(snoozes)) console.log(`  ${id} snoozeUntil ${value} (${note})`);
});
