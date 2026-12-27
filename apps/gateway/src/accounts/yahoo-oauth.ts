import type { SecretBox } from '../crypto.js';
import type { Sql } from '../db.js';
import { say } from '../said.js';

/**
 * Yahoo sign-in for Yahoo mailboxes, instead of an app password. Yahoo uses the usual OAuth 2.0 redirect: the person
 * signs in on Yahoo's page and Yahoo sends the browser back to this server with a code, which is swapped for tokens.
 * It needs an app an administrator registers at developer.yahoo.com, with mail access approved by Yahoo, and the
 * server's own https address for Yahoo to send people back to.
 */

const AUTHORIZE = 'https://api.login.yahoo.com/oauth2/request_auth';
const TOKEN = 'https://api.login.yahoo.com/oauth2/get_token';
const USERINFO = 'https://api.login.yahoo.com/openid/v1/userinfo';
/** Reading and writing mail over IMAP and SMTP, and who the person is. */
export const YAHOO_SCOPE = 'openid email mail-w';

export const YAHOO_SERVERS = {
  imap: { host: 'imap.mail.yahoo.com', port: 993, security: 'tls' },
  smtp: { host: 'smtp.mail.yahoo.com', port: 465, security: 'tls' },
} as const;

/** A refusal from Yahoo's sign-in service, with its error code. */
export class YahooAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface YahooTokens {
  accessToken: string;
  expiresIn: number;
  refreshToken?: string;
  idToken?: string;
}

/** This server's Yahoo app, as an administrator registered it, when Yahoo sign-in can be used. */
export class YahooRegistration {
  constructor(private readonly deps: { sql: Sql; secrets: SecretBox; publicUrl: string | undefined; allowHttp?: boolean | undefined; fetch?: typeof fetch | undefined }) {}

  private get doFetch() {
    return this.deps.fetch ?? fetch;
  }

  /** Where Yahoo sends people back, once the server has its https address. */
  get redirect(): string | undefined {
    const base = this.deps.publicUrl?.replace(/\/+$/, '');
    return base && (base.startsWith('https://') || this.deps.allowHttp) ? `${base}/api/accounts/yahoo/callback` : undefined;
  }

  async values(): Promise<{ clientId: string; clientSecret: string } | undefined> {
    const [row] = await this.deps.sql<{ value: { clientId: string; secret: string } }[]>`SELECT value FROM settings WHERE key = 'yahoo'`;
    return row ? { clientId: row.value.clientId, clientSecret: this.deps.secrets.open(row.value.secret, 'yahoo') } : undefined;
  }

  /** Whether people can sign in with Yahoo now: an app registered, and an https address to come back to. */
  async ready(): Promise<boolean> {
    return Boolean(this.redirect && (await this.values()));
  }

  /** Where to send the browser to sign in with Yahoo. */
  async authorizeUrl(state: string, loginHint?: string): Promise<string | undefined> {
    const app = await this.values();
    if (!app || !this.redirect) return undefined;
    return `${AUTHORIZE}?${new URLSearchParams({ client_id: app.clientId, redirect_uri: this.redirect, response_type: 'code', scope: YAHOO_SCOPE, state, ...(loginHint ? { login_hint: loginHint } : {}) })}`;
  }

  private async token(form: Record<string, string>): Promise<YahooTokens> {
    const app = await this.values();
    if (!app) throw new YahooAuthError('not_configured', say('Yahoo sign-in is not set up on this server any more.'));
    let response: Response;
    try {
      response = await this.doFetch(TOKEN, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${app.clientId}:${app.clientSecret}`).toString('base64')}` },
        body: new URLSearchParams({ ...form, ...(this.redirect ? { redirect_uri: this.redirect } : {}) }).toString(),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new YahooAuthError('unreachable', "Could not reach Yahoo's sign-in service.");
    }
    const data = (await response.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; id_token?: string; error?: string; error_description?: string };
    if (!data.access_token) {
      const code = data.error ?? 'unknown';
      throw new YahooAuthError(code, code === 'invalid_grant' ? say('Yahoo sign-in has expired or was withdrawn. Sign in with Yahoo again to reconnect this account.') : `Yahoo sign-in failed: ${data.error_description ?? code}.`);
    }
    return { accessToken: data.access_token, expiresIn: data.expires_in ?? 3600, ...(data.refresh_token ? { refreshToken: data.refresh_token } : {}), ...(data.id_token ? { idToken: data.id_token } : {}) };
  }

  /** Swaps the code Yahoo sent the browser back with for tokens. */
  exchange(code: string): Promise<YahooTokens> {
    return this.token({ grant_type: 'authorization_code', code });
  }

  refresh(refreshToken: string): Promise<YahooTokens> {
    return this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  /** The address of whoever signed in: from the ID token Yahoo just handed over, else Yahoo's own account details. */
  async addressOf(tokens: YahooTokens): Promise<string | undefined> {
    try {
      const claims = JSON.parse(Buffer.from(tokens.idToken!.split('.')[1]!, 'base64url').toString('utf8')) as { email?: string };
      if (claims.email) return claims.email.toLowerCase();
    } catch {
      // No ID token, or not one that can be read: asked for instead.
    }
    const response = await this.doFetch(USERINFO, { headers: { authorization: `Bearer ${tokens.accessToken}` }, signal: AbortSignal.timeout(20_000) }).catch(() => undefined);
    const info = (await response?.json().catch(() => undefined)) as { email?: string } | undefined;
    return info?.email?.toLowerCase();
  }
}
