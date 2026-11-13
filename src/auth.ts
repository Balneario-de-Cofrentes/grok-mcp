import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { SessionExpiredError } from './errors.js';

export const API_BASE_URL = 'https://api.x.ai/v1';
export const CLI_PROXY_BASE_URL = 'https://cli-chat-proxy.grok.com/v1';
const DEFAULT_CLI_VERSION = '1.0.77';
const OIDC_ISSUER = 'https://auth.x.ai';

/** Renew this long before the stored expiry, like the CLI's default GROK_AUTH_EARLY_INVALIDATION_SECS. */
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const CLI_REFRESH_TIMEOUT_MS = 60 * 1000;

export const CREDENTIAL_NAMES = ['subscription', 'api_key', 'cli_proxy'] as const;

export type CredentialName = (typeof CREDENTIAL_NAMES)[number];

const DEFAULT_AUTH_ORDER: CredentialName[] = ['subscription', 'api_key'];

/** `metered` requests are paid per use; `subscription` ones count against the Grok plan. */
export type Billing = 'metered' | 'subscription';

export interface Credential {
  name: CredentialName;
  baseURL: string;
  billing: Billing;
  headers(): Promise<Record<string, string>>;
  /** Called once after a 401, before retrying with fresh headers. */
  renew?(): Promise<void>;
}

export interface Session {
  accessToken: string;
  expiresAt: number;
}

/**
 * Reads the OIDC session `grok login` stores in ~/.grok/auth.json. The file maps
 * "<issuer>::<client_id>" to an entry with `key` (the access token), `expires_at`
 * and a `refresh_token`. Returns undefined when there is no usable entry.
 */
export async function readSession(authPath: string): Promise<Session | undefined> {
  let raw: string;
  try {
    raw = await readFile(authPath, 'utf8');
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  const entries = Object.values(JSON.parse(raw) ?? {}).filter(
    (entry: any) =>
      typeof entry?.key === 'string' && entry.key.length > 0 && (entry.oidc_issuer ?? OIDC_ISSUER) === OIDC_ISSUER
  ) as any[];
  const sessions = entries.map((entry) => ({
    accessToken: entry.key as string,
    expiresAt: Date.parse(entry.expires_at ?? '') || Number.POSITIVE_INFINITY,
  }));
  return sessions.sort((a, b) => b.expiresAt - a.expiresAt)[0];
}

/**
 * Renews the session by letting the Grok CLI do it: with the early-invalidation
 * window wider than any token lifetime, `grok models` refreshes through the stored
 * refresh_token and rewrites auth.json. The CLI stays the only owner of the
 * rotating refresh token, so this server and an open CLI session never invalidate
 * each other's grant.
 */
export function cliRefresher(cliPath: string, timeoutMs = CLI_REFRESH_TIMEOUT_MS): () => Promise<void> {
  return () =>
    new Promise((resolve, reject) => {
      const { XAI_API_KEY, GROK_API_KEY, ...env } = process.env;
      execFile(
        cliPath,
        ['models'],
        { env: { ...env, GROK_AUTH_EARLY_INVALIDATION_SECS: '31536000' }, timeout: timeoutMs },
        (error) => (error ? reject(new Error(`${cliPath} models failed: ${error.message}`)) : resolve())
      ).stdin?.end();
    });
}

export interface SubscriptionSessionOptions {
  authPath: string;
  refresh: () => Promise<void>;
  now?: () => number;
}

/** Hands out a valid subscription token, renewing it when it is about to expire. */
export class SubscriptionSession {
  private pending?: Promise<string>;
  private lastToken?: string;

  constructor(private readonly options: SubscriptionSessionOptions) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }

  /** Far enough from expiry to hand out without renewing. */
  private isFresh(session: Session): boolean {
    return session.expiresAt - this.now() > REFRESH_SKEW_MS;
  }

  async exists(): Promise<boolean> {
    return (await readSession(this.options.authPath)) !== undefined;
  }

  async token(): Promise<string> {
    const session = await readSession(this.options.authPath);
    if (!session) {
      throw new SessionExpiredError(`No Grok session in ${this.options.authPath}: run \`grok login\``);
    }
    this.lastToken = this.isFresh(session) ? session.accessToken : await this.renew(session.accessToken);
    return this.lastToken;
  }

  /** The API rejected the last token handed out: renew it unless someone already did. */
  async renewRejected(): Promise<void> {
    await this.renew(this.lastToken);
  }

  /** Renews once even when several requests ask at the same time. */
  private renew(staleToken?: string): Promise<string> {
    this.pending ??= this.runRefresh(staleToken).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async runRefresh(staleToken?: string): Promise<string> {
    const current = await readSession(this.options.authPath);
    if (current && current.accessToken !== staleToken && this.isFresh(current)) {
      return current.accessToken;
    }
    try {
      await this.options.refresh();
    } catch (error: any) {
      throw new SessionExpiredError(`Could not renew the Grok session (${error?.message}): run \`grok login\``);
    }
    const session = await readSession(this.options.authPath);
    if (!session || session.expiresAt - this.now() <= 0 || session.accessToken === staleToken) {
      throw new SessionExpiredError('The Grok session was not renewed: run `grok login`');
    }
    return session.accessToken;
  }
}

function subscriptionCredential(
  name: 'subscription' | 'cli_proxy',
  session: SubscriptionSession,
  baseURL: string,
  extraHeaders: Record<string, string> = {}
): Credential {
  return {
    name,
    baseURL,
    billing: 'subscription',
    headers: async () => ({ Authorization: `Bearer ${await session.token()}`, ...extraHeaders }),
    renew: () => session.renewRejected(),
  };
}

export function parseAuthOrder(value: string | undefined): CredentialName[] {
  if (value === undefined || value.trim() === '') {
    return DEFAULT_AUTH_ORDER;
  }
  const names = value.split(',').map((name) => name.trim()).filter(Boolean);
  for (const name of names) {
    if (!CREDENTIAL_NAMES.includes(name as CredentialName)) {
      throw new Error(`Unknown credential "${name}" in GROK_AUTH_ORDER. Use: ${CREDENTIAL_NAMES.join(', ')}`);
    }
  }
  return [...new Set(names)] as CredentialName[];
}

export interface CredentialEnv {
  XAI_API_KEY?: string;
  GROK_AUTH_ORDER?: string;
  GROK_AUTH_FILE?: string;
  GROK_CLI_PATH?: string;
  GROK_CLI_VERSION?: string;
}

/**
 * Builds the credentials to try, in GROK_AUTH_ORDER order, leaving out those that
 * are not set up: no XAI_API_KEY, or no session in auth.json.
 */
export async function buildCredentials(
  env: CredentialEnv,
  refresh?: () => Promise<void>
): Promise<Credential[]> {
  const grokHome = join(homedir(), '.grok');
  const authPath = env.GROK_AUTH_FILE ?? join(grokHome, 'auth.json');
  const session = new SubscriptionSession({
    authPath,
    refresh: refresh ?? cliRefresher(env.GROK_CLI_PATH ?? join(grokHome, 'bin', 'grok')),
  });
  const hasSession = await session.exists();

  const builders: Record<CredentialName, () => Credential | undefined> = {
    subscription: () => (hasSession ? subscriptionCredential('subscription', session, API_BASE_URL) : undefined),
    cli_proxy: () =>
      hasSession
        ? subscriptionCredential('cli_proxy', session, CLI_PROXY_BASE_URL, {
            'x-grok-client-version': env.GROK_CLI_VERSION ?? DEFAULT_CLI_VERSION,
            'x-grok-client-identifier': 'xai-grok-cli',
          })
        : undefined,
    api_key: () =>
      env.XAI_API_KEY
        ? {
            name: 'api_key',
            baseURL: API_BASE_URL,
            billing: 'metered',
            headers: async () => ({ Authorization: `Bearer ${env.XAI_API_KEY}` }),
          }
        : undefined,
  };

  return parseAuthOrder(env.GROK_AUTH_ORDER)
    .map((name) => builders[name]())
    .filter((credential): credential is Credential => credential !== undefined);
}
