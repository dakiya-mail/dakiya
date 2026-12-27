import type { ConnectionSecurity } from '@dakiya/shared';
import { MicrosoftAuthError, type MicrosoftRegistration } from './accounts/microsoft-oauth.js';
import { YahooAuthError, type YahooRegistration } from './accounts/yahoo-oauth.js';
import { GoogleAuthError, type GoogleMail } from './accounts/google-mail.js';
import type { SecretBox } from './crypto.js';
import type { Sql } from './db.js';
import type { MailCredentials } from './mail/backend.js';
import { isAuthFailure } from './sync.js';
import { say } from './said.js';

/** The columns of an account needed to connect to its mail servers. */
export interface AccountRow {
  id: string;
  username: string;
  /** `password`: the secret is the mailbox password. `oauth_microsoft`, `oauth_yahoo` or `oauth_google`: it is that service's refresh token. */
  auth_type: 'password' | 'oauth_microsoft' | 'oauth_yahoo' | 'oauth_google';
  secret_enc: string;
  /** Connected by the organisation's directory with the person's directory password, kept up to date at their sign-ins. */
  directory_mailbox: boolean;
  imap_host: string;
  imap_port: number;
  imap_security: ConnectionSecurity;
  smtp_host: string;
  smtp_port: number;
  smtp_security: ConnectionSecurity;
}

/** Microsoft's answers when renewing that mean the sign-in itself was withdrawn or ran out, and only signing in again helps. */
const SIGN_IN_WITHDRAWN = new Set(['invalid_grant', 'interaction_required', 'consent_required', 'login_required']);

/** Renew a little early so a token never expires in the middle of a connection attempt. */
const EXPIRY_MARGIN_MS = 2 * 60_000;

/**
 * Turns a stored account into something that can log in. For password accounts
 * that is a decryption; for Microsoft accounts it means holding a short-lived
 * access token and renewing it from the stored refresh token.
 */
export class CredentialStore {
  private readonly accessTokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly renewing = new Map<string, Promise<string>>();

  constructor(
    private readonly deps: { sql: Sql; secrets: SecretBox; microsoft?: MicrosoftRegistration | undefined; yahoo?: YahooRegistration | undefined; google?: GoogleMail | undefined },
  ) {}

  async of(account: AccountRow): Promise<MailCredentials> {
    const servers = {
      imap: { host: account.imap_host, port: account.imap_port, security: account.imap_security },
      smtp: { host: account.smtp_host, port: account.smtp_port, security: account.smtp_security },
    };
    if (account.auth_type === 'oauth_microsoft' || account.auth_type === 'oauth_yahoo' || account.auth_type === 'oauth_google') {
      return { username: account.username, auth: { type: 'oauth', accessToken: await this.accessToken(account) }, ...servers };
    }
    return {
      username: account.username,
      auth: { type: 'password', password: this.deps.secrets.open(account.secret_enc, account.id) },
      ...servers,
    };
  }

  /** Stores a token obtained at sign-in, so the first connection does not need a renewal. */
  remember(accountId: string, accessToken: string, expiresInSeconds: number): void {
    this.accessTokens.set(accountId, { token: accessToken, expiresAt: Date.now() + expiresInSeconds * 1000 });
  }

  forget(accountId: string): void {
    this.accessTokens.delete(accountId);
  }

  /**
   * Whether a failure to connect means the account must wait until someone enters a new password or signs in again,
   * rather than being tried again. For a Microsoft account that is only Microsoft withdrawing the sign-in: Outlook's
   * mail server sometimes turns down a token it was just given ("User is authenticated but not connected") and takes
   * the same sign-in again later, so that is tried again like any other failure, with a newly renewed token.
   */
  refused(account: Pick<AccountRow, 'id' | 'auth_type'>, err: unknown): boolean {
    if (account.auth_type === 'password') return isAuthFailure(err);
    if (err instanceof MicrosoftAuthError || err instanceof YahooAuthError || err instanceof GoogleAuthError) return SIGN_IN_WITHDRAWN.has(err.code);
    if (isAuthFailure(err)) this.forget(account.id);
    return false;
  }

  private accessToken(account: AccountRow): Promise<string> {
    const cached = this.accessTokens.get(account.id);
    if (cached && cached.expiresAt - EXPIRY_MARGIN_MS > Date.now()) return Promise.resolve(cached.token);

    // One renewal at a time per account: a refresh token may be single-use.
    let renewal = this.renewing.get(account.id);
    if (!renewal) {
      renewal = this.renew(account).finally(() => this.renewing.delete(account.id));
      this.renewing.set(account.id, renewal);
    }
    return renewal;
  }

  /**
   * Uses a Microsoft mailbox's sign-in for something else of the same person's, such as their calendar: a token for
   * that `scope` from the mailbox's refresh token. Microsoft refuses (consent_required and the like) when the person
   * has not allowed it. The mailbox's own token is left as it is; the refresh token returned is for the caller to keep.
   */
  async exchange(accountId: string, scope: string): Promise<{ accessToken: string; expiresIn: number; refreshToken: string }> {
    const { sql, secrets } = this.deps;
    const microsoft = await this.deps.microsoft?.client();
    if (!microsoft) throw new Error(say('Microsoft sign-in is not set up on this server.'));
    // Not while the mailbox's own token is being renewed: it may replace the refresh token.
    await this.renewing.get(accountId)?.catch(() => {});
    const [row] = await sql<{ secret_enc: string }[]>`SELECT secret_enc FROM accounts WHERE id = ${accountId} AND auth_type = 'oauth_microsoft'`;
    if (!row) throw new Error('Account no longer exists');
    const refreshToken = secrets.open(row.secret_enc, accountId);
    const tokens = await microsoft.refresh(refreshToken, scope);
    return { accessToken: tokens.accessToken, expiresIn: tokens.expiresIn, refreshToken: tokens.refreshToken ?? refreshToken };
  }

  private async renew(account: AccountRow): Promise<string> {
    const { sql, secrets } = this.deps;
    // Read the token fresh: another renewal may have replaced it since this row was loaded.
    const [row] = await sql<{ secret_enc: string }[]>`SELECT secret_enc FROM accounts WHERE id = ${account.id}`;
    if (!row) throw new Error('Account no longer exists');
    let tokens: { accessToken: string; expiresIn: number; refreshToken?: string };
    if (account.auth_type === 'oauth_yahoo') {
      if (!this.deps.yahoo) throw new Error(say('Yahoo sign-in is not set up on this server.'));
      tokens = await this.deps.yahoo.refresh(secrets.open(row.secret_enc, account.id));
    } else if (account.auth_type === 'oauth_google') {
      if (!this.deps.google) throw new Error('Signing in with Google is not set up on this server.');
      tokens = await this.deps.google.refresh(secrets.open(row.secret_enc, account.id));
    } else {
      const microsoft = await this.deps.microsoft?.client();
      if (!microsoft) throw new Error(say('Microsoft sign-in is not set up on this server.'));
      tokens = await microsoft.refresh(secrets.open(row.secret_enc, account.id));
    }

    if (tokens.refreshToken) {
      await sql`UPDATE accounts SET secret_enc = ${secrets.seal(tokens.refreshToken, account.id)} WHERE id = ${account.id}`;
    }
    this.remember(account.id, tokens.accessToken, tokens.expiresIn);
    return tokens.accessToken;
  }
}
