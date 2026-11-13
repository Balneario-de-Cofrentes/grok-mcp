import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AllCredentialsFailedError,
  SessionExpiredError,
  classifyError,
  formatApiError,
} from '../build/errors.js';

const apiError = (status, data) => ({ message: `Request failed with status code ${status}`, response: { status, data } });

test('429 free-usage-exhausted is an exhausted subscription quota', () => {
  const error = apiError(429, { code: 'subscription:free-usage-exhausted', error: 'Free usage exhausted' });
  assert.equal(classifyError(error), 'quota_exhausted');
});

test('a plain 429 rate limit is not a quota problem', () => {
  assert.equal(classifyError(apiError(429, { error: 'Too many requests, slow down' })), 'other');
});

test('402 and credit-related 403 mean no credits or no paid subscription', () => {
  assert.equal(classifyError(apiError(402, { error: 'Payment required' })), 'no_credits');
  const blocked = apiError(403, {
    code: 'personal-team-blocked:spending-limit',
    error: 'You have run out of credits or need a Grok subscription.',
  });
  assert.equal(classifyError(blocked), 'no_credits');
  assert.equal(classifyError(apiError(403, { code: 'permission-denied', error: 'used all available credits' })), 'no_credits');
});

test('401 and a bare 403 mean the credential was rejected', () => {
  assert.equal(classifyError(apiError(401, { error: 'Invalid token' })), 'unauthorized');
  assert.equal(classifyError(apiError(403, 'Forbidden')), 'unauthorized');
});

test('a session that cannot be renewed is an expired token', () => {
  assert.equal(classifyError(new SessionExpiredError('run grok login')), 'token_expired');
});

test('bad requests, server errors and timeouts are other errors', () => {
  assert.equal(classifyError(apiError(400, { error: 'bad model' })), 'other');
  assert.equal(classifyError(apiError(500, 'oops')), 'other');
  assert.equal(classifyError(new Error('timeout of 900000ms exceeded')), 'other');
});

test('formatApiError shows the reason xAI gives, not just the status', () => {
  const error = apiError(403, { code: 'permission-denied', error: 'Your team has used all available credits.' });
  assert.equal(formatApiError(error), 'xAI API 403 permission-denied: Your team has used all available credits.');
});

test('formatApiError handles OpenAI-style, string and transport errors', () => {
  assert.equal(formatApiError(apiError(400, { error: { message: 'bad model' } })), 'xAI API 400: bad model');
  assert.equal(formatApiError(apiError(502, 'Bad Gateway')), 'xAI API 502: Bad Gateway');
  assert.equal(formatApiError(new Error('timeout of 900000ms exceeded')), 'timeout of 900000ms exceeded');
});

test('when every credential fails, each attempt is listed with its kind and a hint', () => {
  const error = new AllCredentialsFailedError([
    { credential: 'subscription', kind: 'no_credits', message: 'xAI API 403 personal-team-blocked:spending-limit: need a Grok subscription' },
    { credential: 'api_key', kind: 'quota_exhausted', message: 'xAI API 429: usage exhausted' },
  ]);
  assert.equal(error.kind, 'quota_exhausted');
  assert.equal(
    formatApiError(error),
    [
      '[subscription] no_credits (no credits or no paid Grok subscription): xAI API 403 personal-team-blocked:spending-limit: need a Grok subscription',
      '[api_key] quota_exhausted (quota exhausted, wait for the usage window to reset): xAI API 429: usage exhausted',
    ].join('\n')
  );
});
