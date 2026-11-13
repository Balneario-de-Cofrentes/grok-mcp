import { chmod, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const HOUR = 60 * 60 * 1000;

/** Writes an auth.json shaped like the one `grok login` leaves in ~/.grok. */
export async function writeAuth(path, { token, expiresAt, issuer = 'https://auth.x.ai' }) {
  const clientId = 'b1a00492-073a-47ea-816f-4c329264a828';
  await writeFile(
    path,
    JSON.stringify({
      [`${issuer}::${clientId}`]: {
        key: token,
        auth_mode: 'oidc',
        refresh_token: 'refresh-fixture',
        expires_at: new Date(expiresAt).toISOString(),
        oidc_issuer: issuer,
        oidc_client_id: clientId,
      },
    })
  );
}

export async function tempDir() {
  return mkdtemp(join(tmpdir(), 'grok-mcp-test-'));
}

export async function writeExecutable(path, content) {
  await writeFile(path, content);
  await chmod(path, 0o755);
}

/**
 * A local stand-in for api.x.ai: `handler(request, body)` returns `{ status, body }`.
 * Records every request it receives.
 */
export async function startFakeApi(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ url: req.url, headers: req.headers, body });
    const reply = await handler(req, body);
    res.writeHead(reply.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(reply.body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  return { url, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}
