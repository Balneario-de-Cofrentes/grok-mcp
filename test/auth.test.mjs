import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  API_BASE_URL,
  CLI_PROXY_BASE_URL,
  SubscriptionSession,
  buildCredentials,
  cliRefresher,
  parseAuthOrder,
  readSession,
} from '../build/auth.js';
import { SessionExpiredError } from '../build/errors.js';
import { HOUR, tempDir, writeAuth, writeExecutable } from './helpers.mjs';

const names = (credentials) => credentials.map((credential) => credential.name);
const noRefresh = async () => assert.fail('refresh should not run');

async function setup({ token = 'token-1', expiresIn = 6 * HOUR } = {}) {
  const dir = await tempDir();
  const authPath = join(dir, 'auth.json');
  await writeAuth(authPath, { token, expiresAt: Date.now() + expiresIn });
  return { dir, authPath };
}

test('readSession returns the access token and expiry, or undefined without a file', async () => {
  const { dir, authPath } = await setup();
  const session = await readSession(authPath);
  assert.equal(session.accessToken, 'token-1');
  assert.ok(session.expiresAt > Date.now() + 5 * HOUR);
  assert.equal(await readSession(join(dir, 'missing.json')), undefined);
});

test('readSession ignores entries from other issuers', async () => {
  const dir = await tempDir();
  const authPath = join(dir, 'auth.json');
  await writeAuth(authPath, { token: 't', expiresAt: Date.now() + HOUR, issuer: 'https://sso.example.com' });
  assert.equal(await readSession(authPath), undefined);
});

test('the default order is subscription first, then the API key', async () => {
  const { authPath } = await setup();
  const credentials = await buildCredentials({ XAI_API_KEY: 'xai-key', GROK_AUTH_FILE: authPath }, noRefresh);
  assert.deepEqual(names(credentials), ['subscription', 'api_key']);
  assert.equal(credentials[0].baseURL, API_BASE_URL);
  assert.equal(credentials[0].billing, 'subscription');
  assert.deepEqual(await credentials[0].headers(), { Authorization: 'Bearer token-1' });
  assert.deepEqual(await credentials[1].headers(), { Authorization: 'Bearer xai-key' });
  assert.equal(credentials[1].billing, 'metered');
});

test('without a session it behaves as before: API key only', async () => {
  const dir = await tempDir();
  const credentials = await buildCredentials(
    { XAI_API_KEY: 'xai-key', GROK_AUTH_FILE: join(dir, 'missing.json') },
    noRefresh
  );
  assert.deepEqual(names(credentials), ['api_key']);
});

test('without an API key only the session is used', async () => {
  const { authPath } = await setup();
  assert.deepEqual(names(await buildCredentials({ GROK_AUTH_FILE: authPath }, noRefresh)), ['subscription']);
});

test('the CLI proxy is only used when listed, with the CLI identification headers', async () => {
  const { authPath } = await setup();
  const env = { XAI_API_KEY: 'xai-key', GROK_AUTH_FILE: authPath };
  assert.ok(!names(await buildCredentials(env, noRefresh)).includes('cli_proxy'));
  const credentials = await buildCredentials({ ...env, GROK_AUTH_ORDER: 'cli_proxy, api_key', GROK_CLI_VERSION: '1.0.80' }, noRefresh);
  assert.deepEqual(names(credentials), ['cli_proxy', 'api_key']);
  assert.equal(credentials[0].baseURL, CLI_PROXY_BASE_URL);
  assert.deepEqual(await credentials[0].headers(), {
    Authorization: 'Bearer token-1',
    'x-grok-client-version': '1.0.80',
    'x-grok-client-identifier': 'xai-grok-cli',
  });
});

test('GROK_AUTH_ORDER rejects unknown names and drops duplicates', () => {
  assert.throws(() => parseAuthOrder('subscription,oauth'), /Unknown credential "oauth"/);
  assert.deepEqual(parseAuthOrder('api_key,api_key'), ['api_key']);
  assert.deepEqual(parseAuthOrder(''), ['subscription', 'api_key']);
});

test('a token far from expiry is used without renewing', async () => {
  const { authPath } = await setup();
  const session = new SubscriptionSession({ authPath, refresh: noRefresh });
  assert.equal(await session.token(), 'token-1');
});

test('a token about to expire is renewed first, once for concurrent callers', async () => {
  const { authPath } = await setup({ expiresIn: 60 * 1000 });
  let refreshes = 0;
  const session = new SubscriptionSession({
    authPath,
    refresh: async () => {
      refreshes += 1;
      await writeAuth(authPath, { token: 'token-2', expiresAt: Date.now() + 6 * HOUR });
    },
  });
  assert.deepEqual(await Promise.all([session.token(), session.token(), session.token()]), ['token-2', 'token-2', 'token-2']);
  assert.equal(refreshes, 1);
});

test('a rejected token is renewed, unless another process already did', async () => {
  const { authPath } = await setup();
  let refreshes = 0;
  const session = new SubscriptionSession({
    authPath,
    refresh: async () => {
      refreshes += 1;
      await writeAuth(authPath, { token: `token-${refreshes + 1}`, expiresAt: Date.now() + 6 * HOUR });
    },
  });
  await session.token();
  await session.renewRejected();
  assert.equal(refreshes, 1);
  assert.equal(await session.token(), 'token-2');

  await writeAuth(authPath, { token: 'from-the-cli', expiresAt: Date.now() + 6 * HOUR });
  await session.renewRejected();
  assert.equal(refreshes, 1, 'the CLI already rotated the token');
});

test('a failed or ineffective renewal is reported as an expired session', async () => {
  const { authPath } = await setup({ expiresIn: -HOUR });
  const failing = new SubscriptionSession({ authPath, refresh: async () => { throw new Error('exit 1'); } });
  await assert.rejects(failing.token(), (error) => error instanceof SessionExpiredError && /exit 1.*grok login/.test(error.message));
  const noop = new SubscriptionSession({ authPath, refresh: async () => {} });
  await assert.rejects(noop.token(), (error) => error instanceof SessionExpiredError && /not renewed/.test(error.message));
});

test('a missing session is reported as an expired session', async () => {
  const dir = await tempDir();
  const session = new SubscriptionSession({ authPath: join(dir, 'missing.json'), refresh: noRefresh });
  await assert.rejects(session.token(), SessionExpiredError);
});

test('cliRefresher runs `grok models` with forced early refresh and without API keys', async () => {
  const { dir, authPath } = await setup({ expiresIn: -HOUR });
  const log = join(dir, 'cli.log');
  const cli = join(dir, 'grok');
  await writeExecutable(
    cli,
    `#!/bin/sh
echo "args=$* early=$GROK_AUTH_EARLY_INVALIDATION_SECS key=\${XAI_API_KEY:-none}" > "${log}"
node -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({"https://auth.x.ai::c": {key: "token-cli", expires_at: new Date(Date.now() + 216e5).toISOString(), oidc_issuer: "https://auth.x.ai"}}))' "${authPath}"
`
  );
  process.env.XAI_API_KEY = 'must-not-leak';
  try {
    const session = new SubscriptionSession({ authPath, refresh: cliRefresher(cli) });
    assert.equal(await session.token(), 'token-cli');
  } finally {
    delete process.env.XAI_API_KEY;
  }
  assert.equal((await readFile(log, 'utf8')).trim(), 'args=models early=31536000 key=none');
});

test('cliRefresher reports a CLI that fails or hangs', async () => {
  const dir = await tempDir();
  const failing = join(dir, 'fail');
  await writeExecutable(failing, '#!/bin/sh\nexit 3\n');
  await assert.rejects(cliRefresher(failing)(), /models failed/);
  const hanging = join(dir, 'hang');
  await writeExecutable(hanging, '#!/bin/sh\nsleep 5\n');
  await assert.rejects(cliRefresher(hanging, 200)(), /models failed/);
});
