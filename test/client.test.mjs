import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { SubscriptionSession } from '../build/auth.js';
import { AllCredentialsFailedError } from '../build/errors.js';
import { GrokApiClient } from '../build/grok-api-client.js';
import { HOUR, startFakeApi, tempDir, writeAuth } from './helpers.mjs';

const OK = { status: 200, body: { output: [], usage: { total_tokens: 10 } } };
const QUOTA = { status: 429, body: { code: 'subscription:free-usage-exhausted', error: 'Free usage exhausted' } };
const NO_CREDITS = {
  status: 403,
  body: { code: 'personal-team-blocked:spending-limit', error: 'You have run out of credits or need a Grok subscription.' },
};

/** Routes on the bearer token, so each credential can get its own answer. */
const api = await startFakeApi((req) => routes[req.headers.authorization] ?? { status: 500, body: 'unexpected token' });
let routes = {};
after(() => api.close());

const keyCredential = (name, token, billing = 'metered') => ({
  name,
  baseURL: api.url,
  billing,
  headers: async () => ({ Authorization: `Bearer ${token}` }),
});

function resetApi(newRoutes) {
  routes = newRoutes;
  api.requests.length = 0;
}

test('no credential at all is a clear startup error', () => {
  assert.throws(() => new GrokApiClient([]), /set XAI_API_KEY or run `grok login`/);
});

test('the first working credential answers and is reported with its billing', async () => {
  resetApi({ 'Bearer sub': OK });
  const client = new GrokApiClient([keyCredential('subscription', 'sub', 'subscription'), keyCredential('api_key', 'key')]);
  const result = await client.createResponse({ model: 'grok-4.3' });
  assert.deepEqual(result, { data: OK.body, credential: 'subscription', billing: 'subscription', skipped: [] });
  assert.equal(api.requests.length, 1);
  assert.equal(api.requests[0].url, '/v1/responses');
  assert.deepEqual(api.requests[0].body, { model: 'grok-4.3' });
});

test('missing credits on the subscription fall back to the API key', async () => {
  resetApi({ 'Bearer sub': NO_CREDITS, 'Bearer key': OK });
  const client = new GrokApiClient([keyCredential('subscription', 'sub', 'subscription'), keyCredential('api_key', 'key')]);
  const result = await client.createChatCompletion({ model: 'grok-4.3' });
  assert.equal(result.credential, 'api_key');
  assert.equal(result.billing, 'metered');
  assert.deepEqual(result.skipped.map((attempt) => [attempt.credential, attempt.kind]), [['subscription', 'no_credits']]);
  assert.deepEqual(api.requests.map((request) => request.url), ['/v1/chat/completions', '/v1/chat/completions']);
});

test('when every credential fails, the error lists why each one did', async () => {
  resetApi({ 'Bearer sub': QUOTA, 'Bearer key': NO_CREDITS });
  const client = new GrokApiClient([keyCredential('cli_proxy', 'sub', 'subscription'), keyCredential('api_key', 'key')]);
  await assert.rejects(client.createResponse({}), (error) => {
    assert.ok(error instanceof AllCredentialsFailedError);
    assert.deepEqual(error.attempts.map((attempt) => [attempt.credential, attempt.kind]), [
      ['cli_proxy', 'quota_exhausted'],
      ['api_key', 'no_credits'],
    ]);
    assert.match(error.message, /\[cli_proxy\] quota_exhausted .*subscription:free-usage-exhausted/);
    return true;
  });
});

test('a bad request is returned at once instead of being retried elsewhere', async () => {
  resetApi({ 'Bearer sub': { status: 400, body: { error: 'bad model' } }, 'Bearer key': OK });
  const client = new GrokApiClient([keyCredential('subscription', 'sub', 'subscription'), keyCredential('api_key', 'key')]);
  await assert.rejects(client.createResponse({}), (error) => error.response?.status === 400);
  assert.equal(api.requests.length, 1);
});

test('a 401 renews the subscription session once and retries', async () => {
  const dir = await tempDir();
  const authPath = join(dir, 'auth.json');
  await writeAuth(authPath, { token: 'old', expiresAt: Date.now() + 6 * HOUR });
  const session = new SubscriptionSession({
    authPath,
    refresh: () => writeAuth(authPath, { token: 'new', expiresAt: Date.now() + 6 * HOUR }),
  });
  resetApi({ 'Bearer old': { status: 401, body: { error: 'token expired' } }, 'Bearer new': OK });
  const client = new GrokApiClient([
    {
      name: 'subscription',
      baseURL: api.url,
      billing: 'subscription',
      headers: async () => ({ Authorization: `Bearer ${await session.token()}` }),
      renew: () => session.renewRejected(),
    },
  ]);
  const result = await client.createResponse({});
  assert.equal(result.credential, 'subscription');
  assert.deepEqual(api.requests.map((request) => request.headers.authorization), ['Bearer old', 'Bearer new']);
});

test('an expired session that cannot be renewed falls back to the API key as token_expired', async () => {
  const dir = await tempDir();
  const authPath = join(dir, 'auth.json');
  await writeAuth(authPath, { token: 'dead', expiresAt: Date.now() - HOUR });
  const session = new SubscriptionSession({ authPath, refresh: async () => { throw new Error('refresh_token revoked'); } });
  resetApi({ 'Bearer key': NO_CREDITS });
  const client = new GrokApiClient([
    { name: 'subscription', baseURL: api.url, billing: 'subscription', headers: async () => ({ Authorization: `Bearer ${await session.token()}` }) },
    keyCredential('api_key', 'key'),
  ]);
  await assert.rejects(client.createResponse({}), (error) => {
    assert.deepEqual(error.attempts.map((attempt) => attempt.kind), ['token_expired', 'no_credits']);
    assert.match(error.message, /\[subscription\] token_expired .*grok login/);
    return true;
  });
  assert.equal(api.requests.length, 1, 'the dead token is never sent');
});
