import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { fail, requireUser } from '../auth.js';
import type { Sql } from '../db.js';
import { requestPublic } from './hosts.js';

/** Pictures larger than this are not passed on; mail pictures are far smaller. */
const MAX_PICTURE_BYTES = 10 * 1024 * 1024;

/** Some senders (including Interac) serve PNGs as generic files. Trust their bytes, not their extension. */
export function pictureType(contentType: string | undefined, body: Buffer): string | undefined {
  const declared = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (/^image\/[a-z0-9.+-]+$/.test(declared)) return declared;
  if (declared && declared !== 'application/octet-stream' && declared !== 'binary/octet-stream') return undefined;
  if (body.length >= 24 && body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && body.toString('ascii', 12, 16) === 'IHDR') return 'image/png';
  if (body.length >= 4 && body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'image/jpeg';
  if (body.length >= 13 && ['GIF87a', 'GIF89a'].includes(body.toString('ascii', 0, 6))) return 'image/gif';
  if (body.length >= 16 && body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

/**
 * How tries at a picture are made. Some senders' servers (Home Depot's, behind an anti-bot service) answer at once
 * or never, at random, about one try in three: so while one try waits, another is started every [everyMs], up to
 * [count], each given up after [timeoutMs], and the first picture back is used. A real answer takes well under a second.
 */
export const PICTURE_TRIES = { count: 6, everyMs: 1_500, timeoutMs: 8_000 };

/** Pictures fetched lately, kept so that one that loaded once shows at once and every time after, even when the sender's server stalls. */
const KEPT_BYTES = 64 * 1024 * 1024;
const KEPT_MS = 86_400_000;

interface KeptPicture {
  type: string;
  body: Buffer;
  at: number;
}

type Tries = typeof PICTURE_TRIES;

/**
 * However many readers ask, this server reaches out to senders' servers only so much at once: tries past
 * [TRIES_AT_ONCE] wait their turn, and past [PICTURES_AT_ONCE] different pictures being fetched a new one is refused.
 */
const TRIES_AT_ONCE = 24;
const PICTURES_AT_ONCE = 64;
let triesRunning = 0;
const waitingForTry: (() => void)[] = [];

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (triesRunning >= TRIES_AT_ONCE) await new Promise<void>((go) => waitingForTry.push(go));
  else triesRunning += 1;
  try {
    return await work();
  } finally {
    // The slot passes straight to the next waiting try, or is given back.
    const next = waitingForTry.shift();
    if (next) next();
    else triesRunning -= 1;
  }
}

/** One try: the picture, 'gone' for an answer that asking again would not change, or 'again' for a stall or failure. */
async function tryPicture(url: string, timeoutMs: number): Promise<{ type: string; body: Buffer } | 'gone' | 'again'> {
  try {
    const picture = await requestPublic(url, {
      protocols: ['http:', 'https:'],
      headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8' },
      maxBytes: MAX_PICTURE_BYTES,
      redirects: 3,
      timeoutMs,
    });
    const type = pictureType(String(picture.headers['content-type'] ?? ''), picture.body);
    if (picture.status === 200 && type) return { type, body: picture.body };
    // Not there, or not a picture: asking again would not change it. A busy or failing server might.
    return picture.status === 429 || picture.status >= 500 ? 'again' : 'gone';
  } catch {
    return 'again';
  }
}

/** A picture, from the first of several overlapping tries to bring one back; undefined when it is no picture or not there. */
export function fetchPicture(url: string, tries: Tries = PICTURE_TRIES): Promise<{ type: string; body: Buffer } | undefined> {
  return new Promise((resolve) => {
    let started = 0;
    let finished = 0;
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    const end = (result: { type: string; body: Buffer } | undefined) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const start = () => {
      if (done || started >= tries.count) return;
      started += 1;
      void inTurn(() => tryPicture(url, tries.timeoutMs)).then((result) => {
        finished += 1;
        if (result === 'gone') return end(undefined);
        if (result !== 'again') return end(result);
        // A try that failed outright is followed at once by the next.
        if (started < tries.count) {
          clearTimeout(timer);
          start();
        } else if (finished === started) end(undefined);
      });
      if (started < tries.count) timer = setTimeout(start, tries.everyMs);
    };
    start();
  });
}

/**
 * Fetches a picture from a message for the reader, so the sender's server sees Dakiya's address, not theirs,
 * and gets no cookie, referrer or browser details. Only pictures, only from the public internet, and only for
 * someone signed in. What comes back is served so that it can only ever be a picture on this origin.
 */
export function imageProxyRoutes(app: FastifyInstance, deps: { sql: Sql; tries?: Tries }): void {
  const auth = { onRequest: requireUser(deps.sql) };
  const query = z.object({ url: z.string().max(2000).regex(/^https?:\/\//i) });
  // By address. A picture is the same for everyone who has its address; one meant for one reader has an address of its own.
  const kept = new Map<string, KeptPicture>();
  let keptBytes = 0;
  const fetching = new Map<string, Promise<{ type: string; body: Buffer } | undefined>>();
  const keep = (url: string, picture: { type: string; body: Buffer }) => {
    if (picture.body.length > KEPT_BYTES / 8) return;
    kept.set(url, { ...picture, at: Date.now() });
    keptBytes += picture.body.length;
    // The oldest go first: a Map keeps the order things were put in.
    for (const [key, old] of kept) {
      if (keptBytes <= KEPT_BYTES) break;
      kept.delete(key);
      keptBytes -= old.body.length;
    }
  };

  // Enough for a long message full of pictures, opened several times a minute; not enough to use Dakiya to call out to the world.
  app.get('/api/image-proxy', { ...auth, config: { rateLimit: { max: 600, timeWindow: 60_000 } } }, async (request, reply) => {
    const parsed = query.safeParse(request.query);
    if (!parsed.success) return fail(reply, 400, 'invalid_request', 'Give the address of a picture.');
    const url = parsed.data.url;
    // Every failure looks the same from outside: nothing is said about what the address led to.
    const missing = () => fail(reply, 404, 'not_found', 'The picture could not be loaded.');
    try {
      let picture: { type: string; body: Buffer } | undefined = kept.get(url);
      if (picture && Date.now() - (picture as KeptPicture).at > KEPT_MS) {
        kept.delete(url);
        keptBytes -= picture.body.length;
        picture = undefined;
      }
      if (!picture) {
        // Several readers (or one message showing a picture twice) asking at once share one fetch.
        let pending = fetching.get(url);
        if (!pending) {
          if (fetching.size >= PICTURES_AT_ONCE) return fail(reply, 503, 'busy', 'Too many pictures are loading; try again shortly.');
          pending = fetchPicture(url, deps.tries ?? PICTURE_TRIES).finally(() => fetching.delete(url));
          fetching.set(url, pending);
        }
        picture = await pending;
        if (picture && !kept.has(url)) keep(url, picture);
      }
      if (!picture) return missing();
      const { type } = picture;
      return reply
        .header('content-type', type)
        .header('x-content-type-options', 'nosniff')
        // Opened on its own (an SVG, say), nothing in it may run or load anything.
        .header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
        .header('content-disposition', 'inline')
        .header('cache-control', 'private, max-age=86400')
        .send(picture.body);
    } catch {
      return missing();
    }
  });
}
