import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

const SCRYPT_LOG_N = 15;
const SCRYPT_OPTS = { N: 2 ** SCRYPT_LOG_N, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

/**
 * Checking a password takes 32 MB and a tenth of a second on purpose, and anyone may ask for one to be checked: only two
 * are worked out at once (leaving half of Node's worker threads to files and names), a few wait, and past that Dakiya
 * says it is busy rather than let a flood of guesses use up the machine.
 */
const AT_ONCE = 2;
const MAY_WAIT = 60;
let working = 0;
const waiting: (() => void)[] = [];

export class PasswordsBusy extends Error {}

async function scryptKey(password: string, salt: Buffer, opts = SCRYPT_OPTS): Promise<Buffer> {
  if (working >= AT_ONCE) {
    if (waiting.length >= MAY_WAIT) throw new PasswordsBusy('too many passwords are being checked');
    // Handed on by whoever finishes, so `working` stays as it is.
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else working += 1;
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password.normalize('NFKC'), salt, 32, opts, (err, key) => (err ? reject(err) : resolve(key)));
    });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else working -= 1;
  }
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptKey(password, salt);
  return `scrypt$${SCRYPT_LOG_N}$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, logN, salt, hash] = stored.split('$');
  if (scheme !== 'scrypt' || !logN || !salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scryptKey(password, Buffer.from(salt, 'base64'), { ...SCRYPT_OPTS, N: 2 ** Number(logN) });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** A random session token and the hash that is stored for it. */
export function newToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: hashToken(token) };
}

/** AES-256-GCM for mail credentials at rest. `context` binds a value to its row. */
export class SecretBox {
  constructor(private readonly key: Buffer) {
    if (key.length !== 32) throw new Error('SecretBox needs a 32-byte key');
  }

  seal(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(context));
    const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join('.');
  }

  open(sealed: string, context: string): string {
    const [version, iv, tag, body] = sealed.split('.');
    if (version !== 'v1' || !iv || !tag || body === undefined) throw new Error('Unrecognised secret format');
    const ivBuf = Buffer.from(iv, 'base64');
    const tagBuf = Buffer.from(tag, 'base64');
    // Pin the IV and GCM tag lengths: a shortened tag must not be accepted, as it would weaken forgery resistance.
    if (ivBuf.length !== 12 || tagBuf.length !== 16) throw new Error('Unrecognised secret format');
    const decipher = createDecipheriv('aes-256-gcm', this.key, ivBuf, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(context));
    decipher.setAuthTag(tagBuf);
    return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString('utf8');
  }
}
