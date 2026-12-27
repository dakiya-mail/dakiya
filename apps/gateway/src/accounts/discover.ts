import { Resolver } from 'node:dns/promises';
import { connect as connectPlain, type Socket } from 'node:net';
import { connect as connectTls } from 'node:tls';
import type { DiscoverResponse, ServerSettings } from '@dakiya/shared';
import { mailServerAddress } from '../mail/hosts.js';
import { say } from '../said.js';

interface Provider {
  domains: RegExp;
  result: Omit<DiscoverResponse, 'source'>;
}

const tls = (host: string, port: number): ServerSettings => ({ host, port, security: 'tls' });
const starttls = (host: string, port: number): ServerSettings => ({ host, port, security: 'starttls' });

const PROVIDERS: Provider[] = [
  {
    domains: /^(gmail|googlemail)\.com$/,
    result: {
      kind: 'gmail',
      provider: 'gmail',
      supported: true,
      imap: tls('imap.gmail.com', 993),
      smtp: tls('smtp.gmail.com', 465),
      note: say('Use an app password. Google issues one only after 2-Step Verification is turned on.'),
    },
  },
  {
    domains: /^(outlook|hotmail|live|msn)\.[a-z.]+$/,
    result: {
      kind: 'microsoft',
      provider: 'microsoft',
      supported: true,
      note: say('Microsoft does not accept passwords from mail apps. You sign in on Microsoft\'s own page instead.'),
    },
  },
  {
    domains: /^(yahoo\.[a-z.]+|ymail\.com|rocketmail\.com)$/,
    result: {
      kind: 'imap',
      provider: 'yahoo',
      supported: true,
      imap: tls('imap.mail.yahoo.com', 993),
      smtp: tls('smtp.mail.yahoo.com', 465),
      note: say('Use an app password generated in your Yahoo account security settings.'),
    },
  },
  {
    domains: /^(icloud|me|mac)\.com$/,
    result: {
      kind: 'imap',
      provider: 'icloud',
      supported: true,
      imap: tls('imap.mail.me.com', 993),
      smtp: starttls('smtp.mail.me.com', 587),
      note: say('Use an app-specific password from your Apple account.'),
    },
  },
];

async function srv(resolver: Resolver, name: string): Promise<{ host: string; port: number } | undefined> {
  try {
    const records = await resolver.resolveSrv(name);
    const best = records.filter((r) => r.name && r.name !== '.').sort((a, b) => a.priority - b.priority)[0];
    return best ? { host: best.name, port: best.port } : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a mail server answers at these settings. Nothing is signed in to. */
export type Answers = (server: ServerSettings) => Promise<boolean>;

const PROBE_MS = 4000;

/**
 * Connects and waits for a mail server's first line: over TLS with a certificate good for that name, or, for STARTTLS,
 * in the clear (its certificate is checked when signing in). Held to the same rule as connecting an account: never this
 * machine or the local network, unless an administrator trusts it.
 */
async function answers({ host, port, security }: ServerSettings): Promise<boolean> {
  let socket: Socket | undefined;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), PROBE_MS)));
  let over = false;
  const greeted = async () => {
    const address = await mailServerAddress(host);
    if (over) return false;
    return new Promise<boolean>((resolve) => {
      socket = security === 'tls' ? connectTls({ host: address.host, port, servername: address.servername ?? host }) : connectPlain({ host: address.host, port });
      socket.once('data', (line: Buffer) => resolve(/^(\* (OK|PREAUTH)|220)\b/i.test(line.toString('latin1'))));
      socket.on('error', () => resolve(false));
      socket.once('close', () => resolve(false));
    });
  };
  try {
    return await Promise.race([greeted().catch(() => false), late]);
  } finally {
    over = true;
    clearTimeout(timer);
    socket?.destroy();
  }
}

/** The servers that take the domain's mail, the preferred first: often the one people sign in to as well. */
async function mx(resolver: Resolver, domain: string): Promise<string[]> {
  try {
    const records = await resolver.resolveMx(domain);
    return records.filter((r) => r.exchange && r.exchange !== '.').sort((a, b) => a.priority - b.priority).slice(0, 2).map((r) => r.exchange.toLowerCase().replace(/\.$/, ''));
  } catch {
    return [];
  }
}

/** Tries the usual names and the domain's MX servers, all at once, and keeps the first of each that answers. */
async function tryServers(resolver: Resolver, domain: string, probe: Answers): Promise<{ imap?: ServerSettings; smtp?: ServerSettings }> {
  const servers = await mx(resolver, domain);
  const hosts = [...new Set([`mail.${domain}`, `imap.${domain}`, ...servers])];
  const senders = [...new Set([`mail.${domain}`, `smtp.${domain}`, ...servers])];
  const first = async (list: ServerSettings[]) => {
    const found = await Promise.all(list.map(probe));
    return list.filter((_, i) => found[i]);
  };
  const [incoming, outgoing] = await Promise.all([first(hosts.map((h) => tls(h, 993))), first(senders.flatMap((h) => [tls(h, 465), starttls(h, 587)]))]);
  const imap = incoming[0];
  // The same server for both, when it does both.
  const smtp = outgoing.find((s) => s.host === imap?.host) ?? outgoing[0];
  return { ...(imap ? { imap } : {}), ...(smtp ? { smtp } : {}) };
}

/** Works out mail server settings for an address: known providers, then RFC 6186 DNS records, then servers that answer, then a guess. */
export async function discover(
  address: string,
  opts: { microsoftSignIn?: boolean; resolver?: Resolver; answers?: Answers } = {},
): Promise<DiscoverResponse> {
  const resolver = opts.resolver ?? new Resolver({ timeout: 2000, tries: 1 });
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();

  const provider = PROVIDERS.find((p) => p.domains.test(domain));
  if (provider?.result.kind === 'microsoft' && !opts.microsoftSignIn) {
    return {
      kind: 'microsoft',
      supported: false,
      source: 'provider',
      note: say('Microsoft accounts need Microsoft sign-in, which is not set up on this server yet; an administrator does that on the Microsoft page. Microsoft refuses passwords and app passwords from mail apps.'),
    };
  }
  if (provider) return { ...provider.result, source: 'provider' };

  const [imaps, submissions, submission] = await Promise.all([
    srv(resolver, `_imaps._tcp.${domain}`),
    srv(resolver, `_submissions._tcp.${domain}`),
    srv(resolver, `_submission._tcp.${domain}`),
  ]);
  if (imaps && (submissions || submission)) {
    return {
      kind: 'imap',
      supported: true,
      imap: tls(imaps.host, imaps.port),
      smtp: submissions ? tls(submissions.host, submissions.port) : starttls(submission!.host, submission!.port),
      source: 'dns',
    };
  }

  const { imap, smtp } = await tryServers(resolver, domain, opts.answers ?? answers);
  if (imap && smtp) return { kind: 'imap', supported: true, imap, smtp, source: 'dns' };

  return {
    kind: 'imap',
    supported: true,
    imap: imap ?? tls(`mail.${domain}`, 993),
    smtp: smtp ?? starttls(imap?.host ?? `mail.${domain}`, 587),
    source: 'guess',
    note: say('These settings are a guess. Check them against your mail provider before continuing.'),
  };
}
