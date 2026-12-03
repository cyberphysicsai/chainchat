import path from 'node:path';

export const fallback = 'https://fixture.invalid/retired';
export const explicit = 'https://fixture.invalid/explicit';
export const recipient = 'telegram:-10042424242';
export const syntheticToken = 'fixture-noncredential-setting';

export const entries = [
  ['9afb44a1-69a7-4ff0-8d46-7a524a2762bf', { mode: 'none' }, { mode: 'webhook', to: fallback }],
  ['a2c24364-6bd3-4c1d-ac70-a5c9906a5b0b', { to: recipient },
    { mode: 'announce', to: recipient, completionDestination: { mode: 'webhook', to: fallback } }],
  ['c005bc1f-69a2-463a-a0a3-c41f631c8ed5', { mode: 'webhook', to: explicit }, { mode: 'webhook', to: explicit }],
  ['c3291051-9abb-4328-986f-dadb71a32299',
    { mode: 'announce', to: recipient, completionDestination: { mode: 'webhook', to: explicit } },
    { mode: 'announce', to: recipient, completionDestination: { mode: 'webhook', to: explicit } }],
];
export const jobs = entries.map(([id, delivery], index) => ({
  id, name: 'Paused legacy fixture ' + (index + 1), enabled: false, notify: true,
  createdAtMs: 1769904000000, updatedAtMs: 1769904000000, agentId: 'main',
  schedule: { kind: 'every', everyMs: 60_000 }, sessionTarget: 'isolated', wakeMode: 'now',
  payload: { kind: 'agentTurn', message: 'Synthetic fixture job.' }, delivery, state: {},
}));
export const legacyBytes = JSON.stringify({ version: 1, jobs }) + '\n';
export function paths(scratch) {
  const state = path.join(scratch, 'state');
  const cron = path.join(state, 'cron');
  const store = path.join(cron, 'jobs.json');
  return {
    state, cron, store, archive: store + '.migrated',
    database: path.join(state, 'state/openclaw.sqlite'),
    config: path.join(state, 'openclaw.json'),
  };
}
