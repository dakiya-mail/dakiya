import type { ServerEvent } from '@dakiya/shared';
import { getPrefs } from './prefs';
import { t, tn } from './i18n';

/**
 * Telling the reader about new mail. Pop-ups inside Dakiya always work.
 * Desktop notifications from the browser need a secure page (HTTPS, or
 * localhost) and the reader's permission, so they are offered only when both
 * are possible.
 */

/** Whether this browser, on this address, can show desktop notifications at all. */
export function desktopSupported(): boolean {
  return typeof window !== 'undefined' && window.isSecureContext === true && 'Notification' in window;
}

export function desktopPermission(): NotificationPermission | 'unsupported' {
  return desktopSupported() ? Notification.permission : 'unsupported';
}

/** Asks the browser for permission. Resolves to whether it was granted. */
export async function askDesktopPermission(): Promise<boolean> {
  if (!desktopSupported()) return false;
  return (await Notification.requestPermission()) === 'granted';
}

let audio: AudioContext | undefined;

/** A short, soft two-note chime, made in the browser so no sound file is needed. */
export function chime(): void {
  try {
    audio ??= new AudioContext();
    const start = audio.currentTime;
    for (const [index, frequency] of [660, 880].entries()) {
      const oscillator = audio.createOscillator();
      const gain = audio.createGain();
      oscillator.frequency.value = frequency;
      oscillator.type = 'sine';
      const at = start + index * 0.12;
      gain.gain.setValueAtTime(0, at);
      gain.gain.linearRampToValueAtTime(0.08, at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.35);
      oscillator.connect(gain).connect(audio.destination);
      oscillator.start(at);
      oscillator.stop(at + 0.4);
    }
  } catch {
    // Browsers refuse sound until the page has been clicked; a missed chime is not worth an error.
  }
}

/** The one-line summary of newly arrived mail. */
export function describeNewMail(event: Extract<ServerEvent, { type: 'new_mail' }>): { title: string; body: string } {
  const [first] = event.messages;
  const from = (m: { from: string }) => m.from || t('Unknown sender');
  if (event.messages.length === 1 && first) return { title: first.mentionsMe ? t('{from} mentioned you', { from: from(first) }) : t('New mail from {from}', { from: from(first) }), body: first.subject || t('(no subject)') };
  const senders = [...new Set(event.messages.map(from))];
  return {
    title: tn(event.messages.length, '{n} new message', '{n} new messages'),
    body: senders.length <= 3 ? t('From {senders}', { senders: senders.join(', ') }) : tn(senders.length - 3, 'From {senders} and {n} more', 'From {senders} and {n} more', { senders: senders.slice(0, 3).join(', ') }),
  };
}

/**
 * Acts on a new-mail event according to the reader's settings. `toast` shows a
 * pop-up inside Dakiya; the desktop notification and the sound are handled here.
 */
export function announceNewMail(event: Extract<ServerEvent, { type: 'new_mail' }>, toast: (text: string) => void): void {
  const prefs = getPrefs();
  const { title, body } = describeNewMail(event);
  if (prefs.notifyToast) toast(`${title}: ${body}`);
  // In the reader's quiet hours the list still shows the mail and the pop-up says so, but nothing sounds or interrupts.
  if (event.quiet) return;
  if (prefs.notifySound) chime();
  // A desktop notification is only useful when the reader is not already looking at Dakiya.
  if (prefs.notifyDesktop && desktopPermission() === 'granted' && document.visibilityState !== 'visible') {
    try {
      const notification = new Notification(title, { body, tag: 'dakiya-new-mail', ...(event.icon ? { icon: event.icon } : {}) });
      notification.onclick = () => {
        window.focus();
        notification.close();
      };
    } catch {
      // Some browsers only allow notifications from a service worker; the pop-up still showed.
    }
  }
}
