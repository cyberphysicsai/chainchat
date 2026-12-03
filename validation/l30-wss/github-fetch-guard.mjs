import './loopback-only.mjs';
import assert from 'node:assert/strict';
import { appendFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fixtureIdentities, issueNumber, privateIssueNumber, privateRepository, repository } from './github-fixture-data.mjs';

const scratch = realpathSync(process.env.CHAINCHAT_FIXTURE_SCRATCH);
assert.match(path.basename(scratch), /^cc-github-preview-rpc-[0-9a-f]{32}$/u);
const traceFile = path.join(scratch, 'github-fixture-transport.jsonl');
const knownCredentials = new Map(Object.entries(fixtureIdentities).map(([role, identity]) =>
  ['Bearer ' + identity.token, role]));
const repoApi = `/repos/${repository}`;
const privateRepoApi = `/repos/${privateRepository}`;
const allowedPaths = new Map([
  ['/user', 'account'],
  [repoApi, 'public-repository'],
  [`${repoApi}/issues/${issueNumber}`, 'public-issue'],
  [privateRepoApi, 'private-repository'],
  [`${privateRepoApi}/issues/${privateIssueNumber}`, 'private-issue'],
]);

function deny(reason) {
  process.stderr.write('CHAINCHAT_FIXTURE_NETWORK_BLOCKED github-transport-' + reason + '\n');
  throw new Error('The fixture rejected an unexpected GitHub request');
}

// Replace only the provider-facing fetch boundary. Keep parsing, credential selection,
// authority checks, HTTP-response handling and caching in the shipped Gateway.
globalThis.fetch = async (input, options) => {
  const request = input instanceof Request ? input : undefined;
  const url = new URL(request?.url ?? String(input));
  const verb = options?.method ?? request?.method ?? 'GET';
  const signal = options?.signal ?? request?.signal;
  signal?.throwIfAborted();
  const operation = allowedPaths.get(url.pathname);
  if (url.origin !== 'https://api.github.com' || url.username || url.password || url.search ||
    url.hash || verb !== 'GET' || !operation) return deny('target');
  const auth = new Headers(options?.headers ?? request?.headers).get('authorization');
  const role = auth === null ? 'anonymous' : knownCredentials.get(auth);
  if (!role || role === 'personal') return deny('credential');
  appendFileSync(traceFile, JSON.stringify({ role, operation }) + '\n', 'utf8');
  if (operation === 'account') {
    const identity = fixtureIdentities[role];
    if (!identity?.accountId) return deny('verification-subject');
    return role === 'denied'
      ? Response.json({ message: 'Synthetic credential rejected' }, { status: 401 })
      : Response.json({ id: identity.accountId, login: `fixture-${role}`, avatar_url: null });
  }
  if (operation === 'private-issue') return deny('private-item');
  if (operation === 'private-repository') return Response.json({ id: 8106, private: true, visibility: 'private' });
  if (operation === 'public-repository') return Response.json({ id: 8105, private: false, visibility: 'public' });
  return Response.json({
    id: 8201, number: issueNumber, title: `Synthetic ${role} issue preview`, state: 'open', comments: 0,
    repository_url: `https://api.github.com${repoApi}`, created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-02T00:00:00Z', user: { login: `fixture-${role}`, avatar_url: null },
  });
};
