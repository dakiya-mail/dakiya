import { randomUUID } from 'node:crypto';
import type { MicrosoftStartResponse } from '@dakiya/shared';
import type { FastifyReply } from 'fastify';
import { fail } from '../auth.js';
import { say } from '../said.js';
import { MicrosoftAuthError, type MicrosoftOAuth, type MicrosoftRegistration, type TokenSet } from './microsoft-oauth.js';

/** A sign-in under way: whose, the code Microsoft gave, how long it lasts, how often Microsoft may be asked, and what it is for. */
interface Flow<For> {
  userId: string;
  deviceCode: string;
  expiresAt: number;
  intervalMs: number;
  nextPollAt: number;
  for: For;
}

/** How a sign-in stands, as told to the browser asking; or, once it is done, the tokens and what it was for. */
export type DevicePoll<For> = { status: 'pending' } | { status: 'failed'; message: string } | { status: 'signed_in'; tokens: TokenSet; for: For };

/** A person has a few sign-ins going at most: starting another lets go of their oldest. */
const PER_PERSON = 5;

/**
 * Signing in with Microsoft by a code typed on Microsoft's page, as adding a mailbox, keeping contacts in step and
 * keeping calendars in step all do: the sign-ins under way, kept in memory only (they last minutes and hold nothing
 * worth keeping), and asking Microsoft how each goes, never faster than it asks. What a sign-in is for (the mailbox to
 * add, say) is kept with it until it is done; what to do then is the caller's.
 */
export class MicrosoftDeviceSignIns<For = undefined> {
  private readonly flows = new Map<string, Flow<For>>();

  /** `scope`: what is asked of Microsoft; mail's when left out. */
  constructor(
    private readonly registration: MicrosoftRegistration | undefined,
    private readonly scope?: string,
  ) {}

  /** The server's Microsoft app, or a refusal said when there is none. */
  async client(reply: FastifyReply): Promise<MicrosoftOAuth | undefined> {
    const client = await this.registration?.client();
    if (!client) await fail(reply, 409, 'not_configured', 'Microsoft sign-in is not set up on this server. An administrator sets it up on the Microsoft page.');
    return client;
  }

  /** Starts a sign-in for a person, for what is given, with the client `client()` gave. */
  async start(reply: FastifyReply, client: MicrosoftOAuth, userId: string, what: For): Promise<MicrosoftStartResponse | FastifyReply> {
    for (const [id, flow] of this.flows) if (flow.expiresAt < Date.now()) this.flows.delete(id);
    const theirs = [...this.flows].filter(([, f]) => f.userId === userId);
    for (const [id] of theirs.slice(0, Math.max(0, theirs.length - (PER_PERSON - 1)))) this.flows.delete(id);
    let flow;
    try {
      flow = await client.start(this.scope);
    } catch (err) {
      return fail(reply, 502, 'microsoft_failed', err instanceof Error ? err.message : say('Microsoft sign-in failed.'));
    }
    const flowId = randomUUID();
    this.flows.set(flowId, { userId, deviceCode: flow.deviceCode, expiresAt: Date.now() + flow.expiresIn * 1000, intervalMs: flow.interval * 1000, nextPollAt: 0, for: what });
    return { flowId, userCode: flow.userCode, verificationUri: flow.verificationUri, expiresIn: flow.expiresIn, interval: flow.interval };
  }

  /**
   * How a person's sign-in goes, asked again and again by the browser while they sign in on Microsoft's page. Signed
   * in, the sign-in is over and its tokens are given, with or without one that lasts: whether that will do is the
   * caller's to say. Someone else's sign-in looks the same as one that does not exist: refused, said to `reply`, and
   * undefined.
   */
  async poll(reply: FastifyReply, userId: string, flowId: string): Promise<DevicePoll<For> | undefined> {
    const flow = this.flows.get(flowId);
    const client = await this.registration?.client();
    if (!client || !flow || flow.userId !== userId) {
      await fail(reply, 404, 'not_found', 'Sign-in not found. Start again.');
      return undefined;
    }
    if (flow.expiresAt < Date.now()) {
      this.flows.delete(flowId);
      return { status: 'failed', message: 'The sign-in code expired before it was used. Start again.' };
    }
    // Microsoft asks not to be asked faster than the interval it gave.
    if (Date.now() < flow.nextPollAt) return { status: 'pending' };
    flow.nextPollAt = Date.now() + flow.intervalMs;
    let tokens;
    try {
      tokens = await client.poll(flow.deviceCode);
    } catch (err) {
      this.flows.delete(flowId);
      // Microsoft's refusals are said in words for people; anything else (an unreachable server) is not worth showing.
      return { status: 'failed', message: err instanceof MicrosoftAuthError ? err.message : say('Microsoft sign-in failed.') };
    }
    if (!tokens) return { status: 'pending' };
    this.flows.delete(flowId);
    return { status: 'signed_in', tokens, for: flow.for };
  }
}

/** Whose account a sign-in was, from Microsoft itself: its address, else its sign-in name, else "microsoft account". */
export async function signedInAs(doFetch: typeof fetch, graph: string, accessToken: string): Promise<string> {
  const me = (await (
    await doFetch(`${graph}/me?$select=mail,userPrincipalName`, { headers: { authorization: `Bearer ${accessToken}` }, signal: AbortSignal.timeout(20_000) }).catch(() => undefined)
  )
    ?.json()
    .catch(() => undefined)) as { mail?: string | null; userPrincipalName?: string } | undefined;
  return (me?.mail || me?.userPrincipalName || 'Microsoft account').toLowerCase().slice(0, 254);
}
