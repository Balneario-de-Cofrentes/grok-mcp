import axios, { AxiosInstance } from 'axios';
import type { Billing, Credential } from './auth.js';
import {
  AllCredentialsFailedError,
  type Attempt,
  FALLBACK_KINDS,
  classifyError,
  describeAttempt,
  formatApiError,
} from './errors.js';

/** Reasoning models with server-side search can run for minutes. */
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000;

export interface ApiResult {
  data: any;
  /** Which credential answered, and so how the request is billed. */
  credential: string;
  billing: Billing;
  /** Credentials tried before, and why each failed. */
  skipped: Attempt[];
}

/**
 * GrokApiClient - talks to xAI with the first credential that works. Quota,
 * credit and auth failures move on to the next credential; any other error
 * (bad request, server error, timeout) is returned at once, since retrying it
 * elsewhere could bill twice.
 */
export class GrokApiClient {
  private axiosInstance: AxiosInstance;

  constructor(private readonly credentials: Credential[]) {
    if (credentials.length === 0) {
      throw new Error(
        'No xAI credential available: set XAI_API_KEY or run `grok login` (see GROK_AUTH_ORDER in the README)'
      );
    }
    this.axiosInstance = axios.create({
      timeout: REQUEST_TIMEOUT_MS,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  /** Responses API: text, image input and the built-in web_search / x_search tools. */
  async createResponse(body: object): Promise<ApiResult> {
    return this.post('/responses', body);
  }

  /** Chat Completions API (legacy), kept for client-side function calling. */
  async createChatCompletion(body: object): Promise<ApiResult> {
    return this.post('/chat/completions', body);
  }

  private async post(path: string, body: object): Promise<ApiResult> {
    const attempts: Attempt[] = [];
    for (const credential of this.credentials) {
      try {
        const data = await this.postWith(credential, path, body);
        return { data, credential: credential.name, billing: credential.billing, skipped: attempts };
      } catch (error) {
        const kind = classifyError(error);
        if (!FALLBACK_KINDS.has(kind)) {
          throw error;
        }
        const attempt = { credential: credential.name, kind, message: formatApiError(error) };
        console.error(`[Auth] ${describeAttempt(attempt)}`);
        attempts.push(attempt);
      }
    }
    throw new AllCredentialsFailedError(attempts);
  }

  /** One credential, renewed and retried once if the API says 401. */
  private async postWith(credential: Credential, path: string, body: object): Promise<any> {
    const send = async () =>
      (
        await this.axiosInstance.post(path, body, {
          baseURL: credential.baseURL,
          headers: await credential.headers(),
        })
      ).data;
    try {
      return await send();
    } catch (error: any) {
      if (error?.response?.status !== 401 || !credential.renew) {
        throw error;
      }
      await credential.renew();
      return send();
    }
  }
}
