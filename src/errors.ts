/**
 * Classifies xAI failures so the calling agent can tell an exhausted quota from
 * missing credits or a dead session, and so the client knows when trying the
 * next credential makes sense.
 */
export type ErrorKind =
  /** Subscription quota used up (429 subscription:free-usage-exhausted and friends). Resets on its own. */
  | 'quota_exhausted'
  /** No credits, spending limit hit, or the account needs a paid Grok subscription (402/403). */
  | 'no_credits'
  /** The subscription session expired and could not be renewed: run `grok login`. */
  | 'token_expired'
  /** The credential was rejected outright (401). */
  | 'unauthorized'
  /** Anything else: bad request, server error, timeout. */
  | 'other';

const KIND_HINTS: Record<ErrorKind, string> = {
  quota_exhausted: 'quota exhausted, wait for the usage window to reset',
  no_credits: 'no credits or no paid Grok subscription',
  token_expired: 'subscription session expired, run `grok login`',
  unauthorized: 'credential rejected',
  other: 'request failed',
};

/** Errors after which another credential may still succeed. */
export const FALLBACK_KINDS: ReadonlySet<ErrorKind> = new Set(['quota_exhausted', 'no_credits', 'token_expired', 'unauthorized']);

/** Raised when the subscription session in ~/.grok/auth.json cannot provide a valid token. */
export class SessionExpiredError extends Error {}

const QUOTA_MARKERS = /usage-exhausted|usage_exhausted|rate-limit-exceeded|quota/i;
const CREDIT_MARKERS = /spending-limit|credits|subscription|billing|payment/i;

function bodyText(data: unknown): string {
  return typeof data === 'string' ? data : JSON.stringify(data ?? '');
}

export function classifyError(error: any): ErrorKind {
  if (error instanceof SessionExpiredError) {
    return 'token_expired';
  }
  const status = error?.response?.status;
  const text = bodyText(error?.response?.data);
  if (status === 429) {
    // A plain 429 without a quota marker is a short-term rate limit, not worth switching credentials for.
    return QUOTA_MARKERS.test(text) || CREDIT_MARKERS.test(text) ? 'quota_exhausted' : 'other';
  }
  if (status === 402) {
    return 'no_credits';
  }
  if (status === 403) {
    return CREDIT_MARKERS.test(text) || /permission-denied/i.test(text) ? 'no_credits' : 'unauthorized';
  }
  if (status === 401) {
    return 'unauthorized';
  }
  return 'other';
}

/** Surfaces the API's own explanation, e.g. exhausted credits behind a bare 403. */
export function formatApiError(error: any): string {
  const status = error?.response?.status;
  if (status === undefined) {
    return error?.message ?? String(error);
  }
  const data = error.response.data;
  const detail =
    typeof data === 'string' ? data : data?.error?.message ?? data?.error ?? data?.message ?? JSON.stringify(data);
  const code = typeof data?.code === 'string' ? ` ${data.code}` : '';
  return `xAI API ${status}${code}: ${detail}`;
}

export interface Attempt {
  credential: string;
  kind: ErrorKind;
  message: string;
}

export function describeAttempt({ credential, kind, message }: Attempt): string {
  return `[${credential}] ${kind} (${KIND_HINTS[kind]}): ${message}`;
}

/** Every configured credential failed; carries one line per attempt. */
export class AllCredentialsFailedError extends Error {
  constructor(readonly attempts: Attempt[]) {
    super(attempts.map(describeAttempt).join('\n'));
  }

  /** The kind of the last attempt decides what the caller should do next. */
  get kind(): ErrorKind {
    return this.attempts[this.attempts.length - 1]?.kind ?? 'other';
  }
}
