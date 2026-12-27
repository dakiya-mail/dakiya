import type { AttachmentInfo, EmailDetail, SmimeOverview, SmimeSigned, SmimeStatus, User } from '@dakiya/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { ApiRequestError, request } from './api';
import { t } from './i18n';
import { withAs } from './sign-ins';
import type { HeldKey, KeyFile } from './smime-core';

/**
 * S/MIME keys kept in this browser only (the server holds their certificates, never the keys), and what is done with
 * them here: opening mail encrypted to them, and signing mail sent from their addresses. The heavy part
 * (`smime-core`, with node-forge) is loaded only when one of these is used.
 *
 * A key is kept in IndexedDB, encrypted with a key of this browser's that cannot be read out of it (WebCrypto,
 * non-extractable), and only for the person who added it. It is removed when they sign out here, or remove it.
 */

const core = () => import('./smime-core');

interface Stored {
  userId: string;
  fingerprint: string;
  emails: string[];
  certPem: string;
  chainPems: string[];
  notAfter: string;
  /** The private key, encrypted with `seal` (AES-GCM). */
  sealed: ArrayBuffer;
  iv: Uint8Array<ArrayBuffer>;
  seal: CryptoKey;
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('dakiya-smime', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys', { keyPath: ['userId', 'fingerprint'] });
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error ?? new Error('IndexedDB'));
  });
}

async function inStore<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  try {
    return await new Promise<T>((resolve, reject) => {
      const done = work(db.transaction('keys', mode).objectStore('keys'));
      done.onsuccess = () => resolve(done.result);
      done.onerror = () => reject(done.error ?? new Error('IndexedDB'));
    });
  } finally {
    db.close();
  }
}

const allStored = () => inStore<Stored[]>('readonly', (store) => store.getAll() as IDBRequest<Stored[]>).catch(() => [] as Stored[]);

/** The keys this person keeps in this browser: which, and for which addresses (not the keys themselves). */
export async function keptHere(userId: string): Promise<{ fingerprint: string; emails: string[] }[]> {
  return (await allStored()).filter((k) => k.userId === userId).map(({ fingerprint, emails }) => ({ fingerprint, emails }));
}

/** Their keys, opened for use. */
async function heldKeys(userId: string): Promise<HeldKey[]> {
  const keys: HeldKey[] = [];
  for (const k of (await allStored()).filter((s) => s.userId === userId)) {
    const keyPem = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: k.iv }, k.seal, k.sealed));
    keys.push({ certPem: k.certPem, chainPems: k.chainPems, keyPem, fingerprint: k.fingerprint, emails: k.emails });
  }
  return keys;
}

async function keep(userId: string, file: KeyFile): Promise<void> {
  const seal = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, seal, new TextEncoder().encode(file.keyPem));
  const stored: Stored = { userId, fingerprint: file.fingerprint, emails: file.emails, certPem: file.certPem, chainPems: file.chainPems, notAfter: file.notAfter, sealed, iv, seal };
  await inStore('readwrite', (store) => store.put(stored));
}

/** Removes a key from this browser. */
export async function forgetHere(userId: string, fingerprint: string): Promise<void> {
  await inStore('readwrite', (store) => store.delete([userId, fingerprint])).catch(() => undefined);
}

/** Removes the keys of someone who signed out here, or of everyone. */
export async function forgetEveryKey(userId?: string): Promise<void> {
  for (const k of await allStored()) if (!userId || k.userId === userId) await forgetHere(k.userId, k.fingerprint);
}

/**
 * Adds a certificate and its key from a .p12 file, keeping the key in this browser only: the file is read here, and
 * the server is given the certificate and its chain. `onlyFingerprint` adds it only if it is that certificate (one
 * kept in another browser, added here too).
 */
export async function addHere(userId: string, bytes: Uint8Array, password: string, onlyFingerprint?: string): Promise<SmimeOverview> {
  const { readKeyFile } = await core();
  const file = await readKeyFile(bytes, password);
  if (onlyFingerprint && file.fingerprint !== onlyFingerprint) throw new Error(t('That file holds another certificate. Choose the .p12 file of this one.'));
  const overview = await request<SmimeOverview>('POST', '/api/smime/certificates/browser', { certificate: file.certPem, chain: file.chainPems });
  await keep(userId, file);
  return overview;
}

/** Signs what the server gave to sign, with the key kept here for the sending address. */
async function signFor(userId: string, address: string, entityBase64: string): Promise<SmimeSigned> {
  const { signDetached, sha256Hex } = await core();
  const key = (await heldKeys(userId)).find((k) => k.emails.includes(address.toLowerCase()));
  if (!key) throw new ApiRequestError(409, 'smime_not_here', t('Your S/MIME key for {address} is not kept in this browser. Add its .p12 file here under Settings, Security, S/MIME, or send without signing.', { address }));
  const entity = Uint8Array.from(atob(entityBase64), (c) => c.charCodeAt(0));
  const signature = signDetached(key, entity);
  let text = '';
  for (let i = 0; i < signature.length; i += 0x8000) text += String.fromCharCode(...signature.subarray(i, i + 0x8000));
  return { digest: await sha256Hex(entity), signature: btoa(text) };
}

/**
 * The server asked for a message (sent or held back) to be signed here, its address's key being kept in this browser:
 * signs what it gave and sends again. Asked again (what it gave was no longer kept), it signs once more.
 */
export async function withSigning<T>(send: (signed?: SmimeSigned) => Promise<T>, asked: ApiRequestError): Promise<T> {
  let ask = asked;
  for (let attempt = 0; ; attempt++) {
    // Whoever this tab shows: their keys only.
    const { user } = await request<{ user: User }>('GET', '/api/auth/me');
    const signed = await signFor(user.id, String(ask.details.address ?? ''), String(ask.details.entity ?? ''));
    try {
      return await send(signed);
    } catch (err) {
      if (!(err instanceof ApiRequestError) || err.code !== 'smime_sign_here' || attempt >= 1) throw err;
      ask = err;
    }
  }
}

/** A message opened here: its text, its files (to download from this browser's memory), and what S/MIME it carried. */
export interface OpenedHere {
  state: 'opened';
  html?: string;
  text?: string;
  attachments: (AttachmentInfo & { url?: string })[];
  smime: SmimeStatus;
}
export type OpeningHere = OpenedHere | { state: 'no_key' | 'not_for_these' } | { state: 'problem'; message: string };

async function openHere(userId: string, email: EmailDetail): Promise<OpeningHere> {
  const keys = await heldKeys(userId);
  if (keys.length === 0) return { state: 'no_key' };
  const { openMessage, SmimeProblem } = await core();
  const response = await fetch(withAs(`/api/emails/${email.id}/raw`), { credentials: 'same-origin' });
  if (!response.ok) return { state: 'problem', message: t('The message could not be fetched to open it.') };
  let opened;
  try {
    opened = await openMessage(new Uint8Array(await response.arrayBuffer()), keys);
  } catch (err) {
    return { state: 'problem', message: err instanceof SmimeProblem ? err.message : t('This message is encrypted in a way Dakiya cannot open in the browser.') };
  }
  if (opened.notForThese) return { state: 'not_for_these' };
  // Whether the signer's certificate is one to trust is the server's to say, from the certificates alone.
  let signed: SmimeStatus['signed'];
  if (opened.signature?.holds) signed = await request<NonNullable<SmimeStatus['signed']>>('POST', `/api/emails/${email.id}/smime-signer`, { certificates: opened.signature.certificates }).catch(() => undefined);
  else if (opened.signature) signed = { status: 'invalid', matchesSender: false };
  const { default: PostalMime } = await import('postal-mime');
  const parsed = await PostalMime.parse(opened.raw);
  const attachments = parsed.attachments.map((a, index) => {
    const bytes = new Uint8Array(typeof a.content === 'string' ? new TextEncoder().encode(a.content) : a.content);
    const contentId = a.contentId?.replace(/^<|>$/g, '');
    const inline = Boolean(contentId && parsed.html?.includes(`cid:${contentId}`) && a.mimeType.startsWith('image/'));
    let dataUrl: string | undefined;
    if (inline) {
      let text = '';
      for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      dataUrl = `data:${a.mimeType};base64,${btoa(text)}`;
    }
    return {
      index,
      filename: a.filename || t('attachment'),
      mimeType: a.mimeType,
      size: bytes.length,
      inline,
      ...(contentId ? { contentId } : {}),
      // Never as the type its sender gave: opened in a tab, a web page would be one of Dakiya's own.
      ...(dataUrl ? { dataUrl } : { url: URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' })) }),
    };
  });
  return {
    state: 'opened',
    ...(parsed.html ? { html: parsed.html } : {}),
    ...(parsed.text ? { text: parsed.text } : {}),
    attachments,
    smime: { encrypted: opened.encrypted, ...(signed ? { signed } : {}) },
  };
}

/**
 * Opens, in this browser, a message the server could not: one encrypted to a key kept here. What it says lives in
 * this tab's memory only while it is open.
 */
export function useOpenedHere(email: EmailDetail | undefined): OpeningHere | undefined {
  const client = useQueryClient();
  const userId = client.getQueryData<User | null>(['me'])?.id;
  const wanted = Boolean(email && userId && email.smime?.problem === 'in_browser');
  const opened = useQuery({
    queryKey: ['smime-here', email?.id, userId],
    queryFn: () => openHere(userId!, email!),
    enabled: wanted,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });
  const data = opened.data;
  // Files opened from the message are let go with it.
  useEffect(() => () => {
    if (data?.state === 'opened') for (const a of data.attachments) if (a.url) URL.revokeObjectURL(a.url);
  }, [data]);
  if (!wanted) return undefined;
  if (opened.isError) return { state: 'problem', message: opened.error instanceof Error ? opened.error.message : t('This message could not be opened.') };
  return data;
}
