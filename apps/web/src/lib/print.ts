import type { EmailDetail } from '@dakiya/shared';
import { longTime } from './format';
import { getPrefs } from './prefs';
import { emailDocument, proxiedPictureSource, sanitizeEmailHtml } from './sanitize';
import { t } from './i18n';

/**
 * The message's own part of the page, kept from changing the heading above it, which says who it is from: its styles hold
 * only inside (a shadow tree), and nothing in it is drawn outside its box. An older browser prints it without its styles.
 */
function apart(body: string): string {
  const box = (inner: string) => `<div style="contain:layout paint!important;position:relative!important">${inner}</div>`;
  if ('shadowRootMode' in HTMLTemplateElement.prototype) {
    return box(`<div><template shadowrootmode="open"><style>img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}</style>${body}</template></div>`);
  }
  const holder = document.implementation.createHTMLDocument('').createElement('div');
  holder.innerHTML = body;
  holder.querySelectorAll('style').forEach((node) => node.remove());
  return box(holder.innerHTML);
}

const escape = (text: string) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const people = (list: { name?: string; address: string }[]) => list.map((p) => (p.name ? `${p.name} <${p.address}>` : p.address)).join(', ');

/**
 * Prints a message: its subject, who it was from and to, when, and its text, on a plain white page.
 * It is laid out in a hidden frame that can show a print dialog but never run anything from the message.
 */
export function printEmail(email: EmailDetail, opts: { allowImages: boolean }): void {
  const rows: [string, string][] = [
    [t('From'), people(email.from)],
    [t('To'), people(email.to)],
    ...(email.cc.length ? ([[t('Cc'), people(email.cc)]] as [string, string][]) : []),
    [t('Date'), longTime(email.receivedAt)],
  ];
  const heading =
    `<h1 style="font-size:20px;margin:0 0 12px">${escape(email.subject || t('(no subject)'))}</h1>` +
    `<table style="font-size:13px;margin:0 0 18px;border-collapse:collapse">${rows
      .map(([label, value]) => `<tr><td style="color:#666;padding:1px 14px 1px 0;vertical-align:top">${label}</td><td>${escape(value)}</td></tr>`)
      .join('')}</table><hr style="border:0;border-top:1px solid #ccc;margin:0 0 18px">`;
  const proxy = getPrefs().imageProxy;
  const body = email.html ? sanitizeEmailHtml(email.html, email.attachments, { proxyImages: proxy }).body : `<pre style="font:inherit;white-space:pre-wrap">${escape(email.text ?? '')}</pre>`;

  const frame = document.createElement('iframe');
  // Same origin so the page can ask it to print; no scripts, so nothing in the message can run.
  frame.setAttribute('sandbox', 'allow-same-origin allow-modals');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden';
  frame.srcdoc = emailDocument(heading + apart(body), { allowImages: opts.allowImages, ...(proxy ? { imageSource: proxiedPictureSource(location.origin) } : {}), background: '#ffffff', text: '#111111', darken: false, fontSize: 14 });
  frame.onload = () => {
    const view = frame.contentWindow;
    if (!view) return frame.remove();
    view.addEventListener('afterprint', () => frame.remove());
    view.focus();
    view.print();
    // Some browsers never say printing is over; the frame is not needed after a while anyway.
    setTimeout(() => frame.remove(), 60_000);
  };
  document.body.appendChild(frame);
}
