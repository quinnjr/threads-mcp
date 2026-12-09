import { describe, it, expect, vi, beforeEach, afterEach, afterAll, type Mock } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import * as http from 'http';
import * as https from 'https';
import { OAuthServer, parseOAuthServerConfig } from '../oauth-server';
import { ThreadsOAuth } from '../oauth';

interface Response {
  statusCode: number;
  body: string;
}

function request(port: number, pathname: string, secure: boolean): Promise<Response> {
  return new Promise((resolve, reject) => {
    const options: https.RequestOptions = {
      host: '127.0.0.1',
      port,
      path: pathname,
      method: 'GET',
    };
    if (secure) {
      options.rejectUnauthorized = false;
    }
    const req = (secure ? https : http).request(options, (res) => {
      let body = '';
      res.setEncoding('utf-8');
      res.on('data', (chunk: string) => (body += chunk));
      res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

// The callback server starts listening asynchronously inside authenticate()
async function waitForServer(port: number, secure: boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await request(port, '/not-found', secure);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw new Error('OAuth callback server never started listening');
}

describe('parseOAuthServerConfig', () => {
  it('defaults to plain HTTP on localhost:48810', () => {
    expect(parseOAuthServerConfig({})).toEqual({
      port: 48810,
      host: 'localhost',
      tls: undefined,
      redirectUri: 'http://localhost:48810/callback',
    });
  });

  it('builds an HTTPS redirect URI when TLS and a host are configured', () => {
    const config = parseOAuthServerConfig({
      THREADS_OAUTH_HOST: 'threads-mcp.test',
      THREADS_TLS_CERT: '/certs/threads-mcp.test.pem',
      THREADS_TLS_KEY: '/certs/threads-mcp.test-key.pem',
    });

    expect(config.tls).toEqual({
      cert: '/certs/threads-mcp.test.pem',
      key: '/certs/threads-mcp.test-key.pem',
    });
    expect(config.redirectUri).toBe('https://threads-mcp.test:48810/callback');
  });

  it('honours an explicit redirect URI and port', () => {
    const config = parseOAuthServerConfig({
      THREADS_REDIRECT_URI: 'https://example.com/auth/',
      THREADS_OAUTH_PORT: '12345',
    });

    expect(config.port).toBe(12345);
    expect(config.redirectUri).toBe('https://example.com/auth/');
  });

  it('rejects a port that is not a valid TCP port', () => {
    expect(() => parseOAuthServerConfig({ THREADS_OAUTH_PORT: 'abc' })).toThrow(
      /THREADS_OAUTH_PORT/
    );
    expect(() => parseOAuthServerConfig({ THREADS_OAUTH_PORT: '70000' })).toThrow(
      /THREADS_OAUTH_PORT/
    );
  });

  it('requires the TLS cert and key to be configured together', () => {
    expect(() => parseOAuthServerConfig({ THREADS_TLS_CERT: '/certs/cert.pem' })).toThrow(
      /THREADS_TLS_CERT and THREADS_TLS_KEY/
    );
    expect(() => parseOAuthServerConfig({ THREADS_TLS_KEY: '/certs/key.pem' })).toThrow(
      /THREADS_TLS_CERT and THREADS_TLS_KEY/
    );
  });
});

describe('OAuthServer', () => {
  let tmpDir: string;
  let certPath: string;
  let keyPath: string;
  let tokenStorePath: string;
  let server: OAuthServer | null = null;
  let openBrowser: Mock<(url: string) => Promise<void>>;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'threads-mcp-oauth-'));
    certPath = path.join(tmpDir, 'threads-mcp.test.pem');
    keyPath = path.join(tmpDir, 'threads-mcp.test-key.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '2',
        '-subj',
        '/CN=threads-mcp.test',
        '-addext',
        'subjectAltName=DNS:threads-mcp.test',
      ],
      { stdio: 'ignore' }
    );
  });

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(ThreadsOAuth.prototype, 'completeOAuthFlow').mockResolvedValue({
      accessToken: 'long-lived-token',
      userId: '17841405793187218',
      expiresIn: 5184000,
    });
    openBrowser = vi.fn(async () => undefined);
    tokenStorePath = path.join(tmpDir, `token-${Date.now()}-${Math.random()}.json`);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.stop();
    server = null;
  });

  it('serves the OAuth callback over HTTPS and stores the exchanged token', async () => {
    const port = await getFreePort();
    server = new OAuthServer({
      appId: 'app-id',
      appSecret: 'app-secret',
      port,
      host: 'threads-mcp.test',
      tls: { cert: certPath, key: keyPath },
      tokenStorePath,
      openBrowser,
    });

    const auth = server.authenticate();
    await waitForServer(port, true);

    expect(openBrowser).toHaveBeenCalledTimes(1);
    const authUrl = openBrowser.mock.calls[0][0];
    expect(authUrl).toContain(
      `redirect_uri=${encodeURIComponent('https://threads-mcp.test:' + port + '/callback')}`
    );

    const response = await request(port, '/callback?code=auth-code#_', true);
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('Authentication Successful');

    await expect(auth).resolves.toEqual({
      accessToken: 'long-lived-token',
      userId: '17841405793187218',
      expiresAt: expect.any(Number),
    });
    expect(JSON.parse(await fs.readFile(tokenStorePath, 'utf-8'))).toMatchObject({
      accessToken: 'long-lived-token',
      userId: '17841405793187218',
    });
    expect(ThreadsOAuth.prototype.completeOAuthFlow).toHaveBeenCalledWith('auth-code');
  });

  it('rejects authentication when the user denies authorization', async () => {
    const port = await getFreePort();
    server = new OAuthServer({
      appId: 'app-id',
      appSecret: 'app-secret',
      port,
      host: 'threads-mcp.test',
      tls: { cert: certPath, key: keyPath },
      tokenStorePath,
      openBrowser,
    });

    const auth = server.authenticate();
    await waitForServer(port, true);

    const rejection = expect(auth).rejects.toThrow('OAuth error: access_denied');
    const response = await request(
      port,
      '/callback?error=access_denied&error_reason=user_denied',
      true
    );
    expect(response.statusCode).toBe(400);

    await rejection;
    await expect(fs.access(tokenStorePath)).rejects.toThrow();
  });

  it('falls back to plain HTTP and localhost when no TLS is configured', async () => {
    const port = await getFreePort();
    server = new OAuthServer({
      appId: 'app-id',
      appSecret: 'app-secret',
      port,
      tokenStorePath,
      openBrowser,
    });

    const auth = server.authenticate();
    await waitForServer(port, false);

    const authUrl = openBrowser.mock.calls[0][0];
    expect(authUrl).toContain(
      `redirect_uri=${encodeURIComponent(`http://localhost:${port}/callback`)}`
    );

    const response = await request(port, '/other', false);
    expect(response.statusCode).toBe(404);

    const rejection = expect(auth).rejects.toThrow(/stopped/i);
    await server.stop();
    await rejection;
  });
});
