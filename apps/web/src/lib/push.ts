import { request } from './api';

/**
 * Notifications while Dakiya is closed. They need three things the browser
 * insists on: a secure page (HTTPS), the app's background worker, and a push
 * service, plus a server set up to push.
 */

/** Starts the background worker. Only in the built app on a secure page; the development server has none. */
export function registerWorker(): void {
  if (!import.meta.env.PROD || !window.isSecureContext || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => void navigator.serviceWorker.register('/sw.js').catch(() => {}));
}

export type PushState =
  /** The browser or the page cannot do it; `why` says which. */
  | { kind: 'unsupported'; why: 'insecure' | 'browser' | 'development' | 'server' }
  | { kind: 'blocked' }
  | { kind: 'off' }
  | { kind: 'on' };

async function worker(): Promise<ServiceWorkerRegistration | undefined> {
  return (await navigator.serviceWorker.getRegistration()) ?? undefined;
}

export async function pushState(): Promise<PushState> {
  if (!window.isSecureContext) return { kind: 'unsupported', why: 'insecure' };
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return { kind: 'unsupported', why: 'browser' };
  const registration = await worker();
  if (!registration) return { kind: 'unsupported', why: 'development' };
  const server = await request<{ available: boolean }>('GET', '/api/push').catch(() => ({ available: false }));
  if (!server.available) return { kind: 'unsupported', why: 'server' };
  if (Notification.permission === 'denied') return { kind: 'blocked' };
  return (await registration.pushManager.getSubscription()) ? { kind: 'on' } : { kind: 'off' };
}

/** The server's key as the bytes the browser wants. */
function keyBytes(base64url: string): Uint8Array<ArrayBuffer> {
  const base64 = base64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(base64url.length / 4) * 4, '=');
  const bytes = new Uint8Array(new ArrayBuffer(atob(base64).length));
  const raw = atob(base64);
  for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

/** Asks permission, subscribes this browser, and tells the server. Returns the state afterwards. */
export async function enablePush(): Promise<PushState> {
  const registration = await worker();
  if (!registration) return pushState();
  if ((await Notification.requestPermission()) !== 'granted') return pushState();
  const { publicKey } = await request<{ available: boolean; publicKey?: string }>('GET', '/api/push');
  if (!publicKey) return pushState();
  const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(publicKey) });
  await request('POST', '/api/push/subscriptions', subscription.toJSON());
  return pushState();
}

/** On opening Dakiya where they are on: they go with this sign-in from now on, and stop when it ends. */
export async function renewPush(): Promise<void> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  const subscription = await (await worker())?.pushManager.getSubscription();
  if (subscription) await request('POST', '/api/push/subscriptions', { ...subscription.toJSON(), refresh: true });
}

export async function disablePush(): Promise<PushState> {
  const subscription = await (await worker())?.pushManager.getSubscription();
  if (subscription) {
    await request('DELETE', '/api/push/subscriptions', { endpoint: subscription.endpoint }).catch(() => {});
    await subscription.unsubscribe();
  }
  return pushState();
}

/** A test notification to the signed-in person's own phones and browsers. Says how many phones it reached. */
export async function sendTestNotification(): Promise<number> {
  return (await request<{ phones: number }>('POST', '/api/push/test')).phones;
}
