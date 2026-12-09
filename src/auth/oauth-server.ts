import { exec } from 'child_process';
import * as fs from 'fs/promises';
import * as http from 'http';
import * as https from 'https';
import * as path from 'path';
import { URL } from 'url';
import { promisify } from 'util';
import { ThreadsOAuth, TokenManager, type StoredToken } from './oauth.js';

export interface OAuthServerConfig {
  appId: string;
  appSecret: string;
  port?: number;
  /** Hostname Threads redirects back to. Must be registered in the Meta app dashboard. */
  host?: string;
  /** Overrides the derived redirect URI (for example behind an HTTPS tunnel). */
  redirectUri?: string;
  /** Enables HTTPS on the callback server. Threads only accepts HTTPS redirect URIs. */
  tls?: OAuthTlsConfig;
  tokenStorePath?: string;
  openBrowser?: (url: string) => Promise<void>;
}

export interface OAuthTlsConfig {
  /** PEM file paths for the callback server's certificate and private key */
  cert: string;
  key: string;
}

/** Settings that can be supplied through environment variables. */
export type OAuthServerEnvConfig = Pick<OAuthServerConfig, 'port' | 'host' | 'redirectUri' | 'tls'>;

const DEFAULT_PORT = 48810; // High port number to avoid collisions
const AUTH_TIMEOUT_MS = 5 * 60 * 1000;

function deriveRedirectUri(config: { host: string; port: number; secure: boolean }): string {
  return `${config.secure ? 'https' : 'http'}://${config.host}:${config.port}/callback`;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Read the callback server settings from the environment.
 *
 * THREADS_OAUTH_PORT    Listen port (default 48810)
 * THREADS_OAUTH_HOST     Hostname in the redirect URI (default localhost)
 * THREADS_TLS_CERT/KEY   PEM files; when set, the callback server speaks HTTPS
 * THREADS_REDIRECT_URI   Full override of the redirect URI
 */
export function parseOAuthServerConfig(env: NodeJS.ProcessEnv): OAuthServerEnvConfig {
  let port = DEFAULT_PORT;
  const portValue = env.THREADS_OAUTH_PORT;
  if (portValue) {
    port = Number(portValue);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(
        `THREADS_OAUTH_PORT must be an integer between 1 and 65535, got "${portValue}"`
      );
    }
  }

  const cert = env.THREADS_TLS_CERT;
  const key = env.THREADS_TLS_KEY;
  if (!cert !== !key) {
    throw new Error('THREADS_TLS_CERT and THREADS_TLS_KEY must be set together');
  }

  const host = env.THREADS_OAUTH_HOST || 'localhost';
  const tls = cert && key ? { cert, key } : undefined;

  return {
    port,
    host,
    redirectUri: env.THREADS_REDIRECT_URI || deriveRedirectUri({ host, port, secure: !!tls }),
    tls,
  };
}

const execAsync = promisify(exec);

async function openUrlInSystemBrowser(url: string): Promise<void> {
  const platform = process.platform;

  try {
    if (platform === 'darwin') {
      await execAsync(`open "${url}"`);
    } else if (platform === 'win32') {
      await execAsync(`start "" "${url}"`);
    } else {
      // Linux/Unix
      await execAsync(`xdg-open "${url}"`);
    }
  } catch {
    // Browser opening failed, user will need to copy URL manually
  }
}

/**
 * OAuth Server that handles the complete authentication flow
 * Automatically opens browser, handles callback, and stores tokens
 */
export class OAuthServer {
  private oauth: ThreadsOAuth;
  private server: http.Server | https.Server | null = null;
  private readonly port: number;
  private readonly host: string;
  private readonly tls: OAuthTlsConfig | null;
  /** The redirect URI that must be registered in the Meta app dashboard. */
  readonly redirectUri: string;
  private tokenStorePath: string;
  private readonly openBrowser: (url: string) => Promise<void>;
  private authTimeout: NodeJS.Timeout | null = null;
  private serverClosed: Promise<void> = Promise.resolve();
  private resolveAuth: ((token: StoredToken) => void) | null = null;
  private rejectAuth: ((error: Error) => void) | null = null;

  constructor(config: OAuthServerConfig) {
    this.port = config.port ?? DEFAULT_PORT;
    this.host = config.host ?? 'localhost';
    this.tls = config.tls ?? null;
    this.tokenStorePath = config.tokenStorePath || path.join(process.cwd(), '.threads-token.json');
    this.redirectUri =
      config.redirectUri ??
      deriveRedirectUri({ host: this.host, port: this.port, secure: this.tls !== null });
    this.openBrowser = config.openBrowser ?? openUrlInSystemBrowser;

    this.oauth = new ThreadsOAuth({
      appId: config.appId,
      appSecret: config.appSecret,
      redirectUri: this.redirectUri,
    });
  }

  private get protocol(): 'http' | 'https' {
    return this.tls ? 'https' : 'http';
  }

  /**
   * Start the OAuth flow
   * Opens browser and waits for user to authorize
   */
  async authenticate(): Promise<StoredToken> {
    // Check if we have a valid token already
    const existingToken = await this.loadToken();
    if (existingToken && this.isTokenValid(existingToken)) {
      console.error('✅ Found existing valid token - authentication complete!');
      console.error(`   Token expires: ${new Date(existingToken.expiresAt).toLocaleString()}`);
      return existingToken;
    }

    if (existingToken && !this.isTokenValid(existingToken)) {
      console.error('⚠️  Existing token expired - refreshing authentication...');
    } else {
      console.error('🔐 No valid token found - starting OAuth authentication...');
    }

    console.error(
      `📡 Starting local OAuth callback server on ${this.protocol}://127.0.0.1:${this.port}`
    );
    console.error(`🔗 Redirect URI: ${this.redirectUri}`);
    console.error('🌐 Your browser will open automatically for Threads authorization...');

    const tlsOptions = await this.loadTlsOptions();

    return new Promise((resolve, reject) => {
      this.resolveAuth = resolve;
      this.rejectAuth = reject;

      const handler = (req: http.IncomingMessage, res: http.ServerResponse) =>
        this.handleRequest(req, res);
      this.server = tlsOptions
        ? https.createServer(tlsOptions, handler)
        : http.createServer(handler);
      // A port clash surfaces here; without a listener the promise would hang until the timeout
      this.server.once('error', (error) => this.settle({ error }));
      // Loopback only: the authorizing browser runs locally and the callback carries the auth code
      this.server.listen(this.port, '127.0.0.1', async () => {
        this.authTimeout = setTimeout(
          () => this.settle({ error: new Error('Authentication timeout after 5 minutes') }),
          AUTH_TIMEOUT_MS
        );
        try {
          const authUrl = this.oauth.getAuthorizationUrl(
            [
              'threads_basic',
              'threads_content_publish',
              'threads_manage_insights',
              'threads_manage_replies',
              'threads_read_replies',
            ],
            Math.random().toString(36).substring(7) // CSRF state
          );

          console.error('');
          console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
          console.error('🌐 OPENING BROWSER FOR THREADS AUTHORIZATION');
          console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
          console.error('');
          console.error('👉 Your browser will open automatically in a moment...');
          console.error('');
          console.error('📝 Please:');
          console.error('   1. Log in to your Threads account');
          console.error('   2. Authorize the application');
          console.error('   3. You will be redirected back automatically');
          console.error('');
          console.error("🔗 If browser doesn't open automatically, copy this URL:");
          console.error(`   ${authUrl}`);
          console.error('');
          console.error('⏳ Waiting for authorization...');
          console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
          console.error('');

          // Try to open browser
          await this.openBrowser(authUrl);
        } catch (error) {
          this.settle({ error: toError(error) });
        }
      });
    });
  }

  /**
   * Stop the callback server and fail any authentication that is still waiting on it.
   */
  async stop(): Promise<void> {
    this.settle({ error: new Error('OAuth server stopped') });
    await this.serverClosed;
  }

  /**
   * Settle the pending authentication exactly once and tear down the callback server.
   * Every exit path (callback, denial, listen error, timeout, stop) goes through here.
   */
  private settle(result: { token: StoredToken } | { error: Error }): void {
    if (this.authTimeout) {
      clearTimeout(this.authTimeout);
      this.authTimeout = null;
    }
    const server = this.server;
    this.server = null;
    if (server) {
      this.serverClosed = new Promise((resolve) => {
        server.close(() => resolve());
        // Browsers keep the success page's keep-alive socket open; do not wait on it
        server.closeAllConnections?.();
      });
    }

    const resolve = this.resolveAuth;
    const reject = this.rejectAuth;
    this.resolveAuth = null;
    this.rejectAuth = null;
    if ('token' in result) {
      resolve?.(result.token);
    } else {
      reject?.(result.error);
    }
  }

  private async loadTlsOptions(): Promise<https.ServerOptions | undefined> {
    if (!this.tls) {
      return undefined;
    }
    try {
      const [cert, key] = await Promise.all([
        fs.readFile(this.tls.cert),
        fs.readFile(this.tls.key),
      ]);
      return { cert, key };
    } catch (error) {
      throw new Error(
        `Failed to load TLS files for the OAuth callback server: ${toError(error).message}`
      );
    }
  }

  /**
   * Get a token manager with automatic refresh
   */
  async getTokenManager(): Promise<TokenManager> {
    const token = await this.authenticate();
    const tokenManager = new TokenManager(this.oauth);
    tokenManager.setToken(token);
    return tokenManager;
  }

  /**
   * Handle HTTP requests to the OAuth callback server
   */
  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url || '', `${this.protocol}://${this.host}:${this.port}`);

    if (url.pathname === '/callback') {
      const code = url.searchParams.get('code');
      const error = url.searchParams.get('error');

      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(this.getErrorPage(error));
        this.settle({ error: new Error(`OAuth error: ${error}`) });
        return;
      }

      if (!code) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end(this.getErrorPage('No authorization code received'));
        this.settle({ error: new Error('No authorization code received') });
        return;
      }

      try {
        console.error('🔄 Exchanging authorization code for tokens...');

        // Complete OAuth flow
        const result = await this.oauth.completeOAuthFlow(code);

        const token: StoredToken = {
          accessToken: result.accessToken,
          expiresAt: Date.now() + result.expiresIn * 1000,
          userId: result.userId,
        };

        // Save token
        await this.saveToken(token);

        console.error('');
        console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.error('✅ AUTHORIZATION SUCCESSFUL!');
        console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.error('');
        console.error(`👤 User ID: ${result.userId}`);
        console.error(`⏰ Token expires in ${Math.floor(result.expiresIn / 86400)} days`);
        console.error(`💾 Token saved to: ${this.tokenStorePath}`);
        console.error('');
        console.error('🎉 You can close the browser window now!');
        console.error('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
        console.error('');

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(this.getSuccessPage());

        this.settle({ token });
      } catch (error) {
        console.error('❌ Authentication failed:', error);
        res.writeHead(500, { 'Content-Type': 'text/html' });
        res.end(this.getErrorPage((error as Error).message));
        this.settle({ error: toError(error) });
      }
    } else {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    }
  }

  /**
   * Save token to file
   */
  private async saveToken(token: StoredToken): Promise<void> {
    await fs.writeFile(this.tokenStorePath, JSON.stringify(token, null, 2), 'utf-8');
  }

  /**
   * Load token from file
   */
  private async loadToken(): Promise<StoredToken | null> {
    try {
      const data = await fs.readFile(this.tokenStorePath, 'utf-8');
      return JSON.parse(data);
    } catch {
      return null;
    }
  }

  /**
   * Check if token is valid (not expired)
   */
  private isTokenValid(token: StoredToken): boolean {
    return token.expiresAt > Date.now();
  }

  /**
   * HTML page shown after successful authentication
   */
  private getSuccessPage(): string {
    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Authentication Successful</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
    }
    .container {
      background: white;
      padding: 3rem;
      border-radius: 16px;
      box-shadow: 0 20px 60px rgba(0,0,0,0.3);
      text-align: center;
      max-width: 500px;
    }
    h1 {
      color: #2d3748;
      margin: 0 0 1rem 0;
      font-size: 2rem;
    }
    .checkmark {
      width: 80px;
      height: 80px;
      border-radius: 50%;
      display: block;
      margin: 0 auto 2rem;
      background: #48bb78;
      position: relative;
    }
    .checkmark::after {
      content: '';
      position: absolute;
      width: 25px;
      height: 50px;
      border: solid white;
      border-width: 0 6px 6px 0;
      top: 10px;
      left: 28px;
      transform: rotate(45deg);
    }
    p {
      color: #4a5568;
      line-height: 1.6;
      margin: 0.5rem 0;
    }
    .close-msg {
      margin-top: 2rem;
      font-size: 0.9rem;
      color: #718096;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="checkmark"></div>
    <h1>✅ Authentication Successful!</h1>
    <p><strong>Your Threads account has been connected.</strong></p>
    <p>You can now close this window and return to Claude Desktop.</p>
    <p class="close-msg">This window will close automatically in 5 seconds...</p>
  </div>
  <script>
    setTimeout(() => window.close(), 5000);
  </script>
</body>
</html>
    `;
  }

  /**
   * HTML page shown after authentication error
   */
  private getErrorPage(error: string): string {
    return `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Authentication Failed</title>
  <style>
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      background: linear-gradient(135deg, #f093fb 0%, #f5576c 100%);
    }
    .container {
      background: white;
      padding: 3rem;
      border-radius: 16px;
      box-shadow: 0 20px 60px rgba(0,0,0,0.3);
      text-align: center;
      max-width: 500px;
    }
    h1 {
      color: #2d3748;
      margin: 0 0 1rem 0;
      font-size: 2rem;
    }
    .error-icon {
      width: 80px;
      height: 80px;
      border-radius: 50%;
      display: block;
      margin: 0 auto 2rem;
      background: #f56565;
      position: relative;
    }
    .error-icon::before,
    .error-icon::after {
      content: '';
      position: absolute;
      width: 6px;
      height: 50px;
      background: white;
      top: 15px;
      left: 37px;
    }
    .error-icon::before {
      transform: rotate(45deg);
    }
    .error-icon::after {
      transform: rotate(-45deg);
    }
    p {
      color: #4a5568;
      line-height: 1.6;
      margin: 0.5rem 0;
    }
    .error-msg {
      background: #fed7d7;
      color: #c53030;
      padding: 1rem;
      border-radius: 8px;
      margin: 1.5rem 0;
      font-family: monospace;
      font-size: 0.9rem;
    }
  </style>
</head>
<body>
  <div class="container">
    <div class="error-icon"></div>
    <h1>❌ Authentication Failed</h1>
    <p>There was an error connecting your Threads account.</p>
    <div class="error-msg">${this.escapeHtml(error)}</div>
    <p>Please close this window and try again.</p>
  </div>
</body>
</html>
    `;
  }

  /**
   * Escape HTML to prevent XSS
   */
  private escapeHtml(text: string): string {
    const map: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#039;',
    };
    return text.replace(/[&<>"']/g, (m) => map[m]);
  }
}
