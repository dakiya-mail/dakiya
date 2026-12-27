import { t } from './i18n';
/**
 * Puts text on the clipboard. Browsers offer their clipboard only to https pages (and localhost), so on a plain-http
 * address, such as the development server, the text is copied the older way: selected in a hidden box and copied.
 * Rejects when neither works, so the caller can say so.
 */
export async function copyText(text: string): Promise<void> {
  if (window.isSecureContext && navigator.clipboard) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const box = document.createElement('textarea');
  box.value = text;
  box.setAttribute('readonly', '');
  box.style.position = 'fixed';
  box.style.opacity = '0';
  box.style.pointerEvents = 'none';
  // Inside an open modal dialog, so the box is in the part of the page that may take focus.
  (document.querySelector('dialog[open]') ?? document.body).appendChild(box);
  const before = document.activeElement as HTMLElement | null;
  box.select();
  box.setSelectionRange(0, text.length);
  let done = false;
  try {
    done = document.execCommand('copy');
  } finally {
    box.remove();
    before?.focus?.();
  }
  if (!done) throw new Error(t('The browser would not copy.'));
}
