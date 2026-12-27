/**
 * Microsoft sign-in for mailboxes that no longer accept passwords (Outlook.com,
 * Hotmail, Live, and Microsoft 365).
 *
 * This uses the device-code flow: the user opens Microsoft's page, types a short
 * code and approves, while the gateway waits for the result. It needs no
 * redirect address, so it works on any hostname, including plain-HTTP ones on a
 * private network where Microsoft's redirect-based sign-in is not allowed.
 */

import type { MicrosoftSettings } from '@dakiya/shared';
import type { Sql } from '../db.js';
import { filled, say } from '../said.js';

/** Mail access over IMAP and SMTP, plus a refresh token so the user signs in once. */
export const MICROSOFT_SCOPE =
  'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send offline_access';

export const MICROSOFT_SERVERS = {
  imap: { host: 'outlook.office365.com', port: 993, security: 'tls' },
  smtp: { host: 'smtp-mail.outlook.com', port: 587, security: 'starttls' },
} as const;

export interface DeviceFlow {
  deviceCode: string;
  /** The short code the user types on Microsoft's page. */
  userCode: string;
  verificationUri: string;
  /** Seconds until the code stops working. */
  expiresIn: number;
  /** Seconds to wait between checks. */
  interval: number;
}

export interface TokenSet {
  accessToken: string;
  /** Seconds the access token is valid for. */
  expiresIn: number;
  /** Microsoft may replace the refresh token on any use; absent means keep the old one. */
  refreshToken?: string;
}

/** A refusal from Microsoft's sign-in service, with its error code. */
export class MicrosoftAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const FRIENDLY: Record<string, string> = {
  authorization_declined: say('The sign-in was declined on Microsoft\'s page.'),
  expired_token: say('The sign-in code expired before it was used. Start again.'),
  bad_verification_code: say('Microsoft did not recognise the sign-in code. Start again.'),
  invalid_grant: say('Microsoft sign-in has expired or was revoked. Sign in again to reconnect this account.'),
  invalid_client: say('Microsoft rejected this server\'s app registration. An administrator should check the application ID on the Microsoft page, and that public client flows are allowed.'),
  unauthorized_client: say('This server\'s Microsoft app registration does not allow this kind of account or sign-in.'),
};

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

export class MicrosoftOAuth {
  constructor(
    private readonly clientId: string,
    private readonly tenant: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  private async post<T>(endpoint: 'devicecode' | 'token', form: Record<string, string>): Promise<T> {
    const url = `https://login.microsoftonline.com/${encodeURIComponent(this.tenant)}/oauth2/v2.0/${endpoint}`;
    let res: Response;
    try {
      res = await this.fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: this.clientId, ...form }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new MicrosoftAuthError('unreachable', say('Could not reach Microsoft\'s sign-in service.'));
    }
    return (await res.json().catch(() => ({ error: 'bad_response' }))) as T;
  }

  private fail(body: TokenResponse): never {
    const code = body.error ?? 'unknown';
    // Microsoft's descriptions carry trace ids and timestamps; only the first line is useful.
    const detail = body.error_description?.split(/\r?\n/)[0]?.slice(0, 200);
    throw new MicrosoftAuthError(code, FRIENDLY[code] ?? detail ?? filled(say('Microsoft sign-in failed ({code}).'), { code }));
  }

  private tokens(body: TokenResponse): TokenSet {
    if (!body.access_token) this.fail(body);
    return {
      accessToken: body.access_token,
      expiresIn: body.expires_in ?? 3600,
      ...(body.refresh_token ? { refreshToken: body.refresh_token } : {}),
    };
  }

  /** Starts a sign-in for mail (the default), or for another `scope` such as the calendar's. */
  async start(scope = MICROSOFT_SCOPE): Promise<DeviceFlow> {
    const body = await this.post<
      TokenResponse & { device_code?: string; user_code?: string; verification_uri?: string; interval?: number }
    >('devicecode', { scope });
    if (!body.device_code || !body.user_code || !body.verification_uri) this.fail(body);
    return {
      deviceCode: body.device_code,
      userCode: body.user_code,
      verificationUri: body.verification_uri,
      expiresIn: body.expires_in ?? 900,
      interval: body.interval ?? 5,
    };
  }

  /** Asks whether the user has finished signing in. Returns undefined while they have not. */
  async poll(deviceCode: string): Promise<TokenSet | undefined> {
    const body = await this.post<TokenResponse>('token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: deviceCode,
    });
    if (body.error === 'authorization_pending' || body.error === 'slow_down') return undefined;
    return this.tokens(body);
  }

  async refresh(refreshToken: string, scope = MICROSOFT_SCOPE): Promise<TokenSet> {
    return this.tokens(
      await this.post<TokenResponse>('token', {
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        scope,
      }),
    );
  }
}

/** The two values that identify an app registration to Microsoft. */
export interface MicrosoftRegistrationValues {
  clientId: string;
  tenant: string;
}

/**
 * This server's app registration. What an administrator entered in the console
 * wins; the environment is used until they have, so nothing needs a restart.
 */
export class MicrosoftRegistration {
  private built: { key: string; client: MicrosoftOAuth } | undefined;

  constructor(
    private readonly deps: { sql: Sql; fallback?: MicrosoftRegistrationValues | undefined; fetch?: typeof fetch | undefined },
  ) {}

  async values(): Promise<(MicrosoftRegistrationValues & { source: Exclude<MicrosoftSettings['source'], 'none'> }) | undefined> {
    const [row] = await this.deps.sql<{ value: Partial<MicrosoftRegistrationValues> | null }[]>`SELECT value FROM settings WHERE key = 'microsoft'`;
    if (row?.value?.clientId && row.value.tenant) return { clientId: row.value.clientId, tenant: row.value.tenant, source: 'console' };
    return this.deps.fallback ? { ...this.deps.fallback, source: 'environment' } : undefined;
  }

  /** Undefined when the server has no app registration. */
  async client(): Promise<MicrosoftOAuth | undefined> {
    const values = await this.values();
    if (!values) return undefined;
    const key = `${values.tenant}/${values.clientId}`;
    if (this.built?.key !== key) this.built = { key, client: this.for(values) };
    return this.built.client;
  }

  /** A client for values that are not saved, to try them out. */
  for(values: MicrosoftRegistrationValues): MicrosoftOAuth {
    return new MicrosoftOAuth(values.clientId, values.tenant, this.deps.fetch);
  }
}
