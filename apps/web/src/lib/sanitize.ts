import type { AttachmentInfo } from '@dakiya/shared';
import DOMPurify from 'dompurify';
import { withoutTracking } from './tracking';
import { withAs } from './sign-ins';

export interface SafeHtml {
  /** Sanitised markup for the body of the sandboxed frame. */
  body: string;
  /** How many images would load from the sender's servers. */
  remoteImages: number;
  /** Links whose text names one website while they lead to another. */
  deceptiveLinks: number;
  /** Links that had tracking codes taken off. */
  cleanedLinks: number;
}

/** The website a piece of link text claims to go to, when the text is itself an address. */
function claimedHost(text: string): string | undefined {
  const match = /^\s*(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/?#:]\S*)?\s*$/i.exec(text);
  return match?.[1]?.toLowerCase().replace(/^www\./, '');
}

/** True when link text that reads as a web address belongs to a different site than the link opens. */
export function linkDeceives(text: string, href: string): boolean {
  const claimed = claimedHost(text);
  if (!claimed) return false;
  let actual: string;
  try {
    const url = new URL(href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
    actual = url.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return false;
  }
  // A link to a subdomain of the named site, or the other way round, is the same site.
  return actual !== claimed && !actual.endsWith('.' + claimed) && !claimed.endsWith('.' + actual);
}

// Mail never needs these, and each is a way to phish or to load something remote.
const FORBIDDEN_TAGS = ['form', 'input', 'button', 'select', 'textarea', 'iframe', 'frame', 'object', 'embed', 'base', 'link', 'meta', 'svg', 'math', 'audio', 'video'];

/**
 * Cleans untrusted mail HTML. This is one of three layers: the result is shown
 * in a sandboxed frame that cannot run scripts, under a policy that blocks
 * every network load except images the reader has agreed to.
 */
/** The address of a picture on the web, fetched for the reader by Dakiya instead of by their browser. */
export const proxiedPicture = (src: string) => withAs(`/api/image-proxy?url=${encodeURIComponent(src.startsWith('//') ? `https:${src}` : src)}`);

/** The picture's own address again, from one written by `proxiedPicture`; any other as it is. */
export function ownPicture(src: string): string {
  const url = /^\/api\/image-proxy\?url=([^&]*)/.exec(src)?.[1];
  if (url === undefined) return src;
  try {
    return decodeURIComponent(url);
  } catch {
    return src;
  }
}

/** HTML from the editor with every picture at its own address, as it is saved and sent. */
export const ownPictures = (html: string) =>
  html.replace(/(\ssrc=")(\/api\/image-proxy\?url=[^"]*)"/g, (_, before: string, src: string) => `${before}${ownPicture(src.replace(/&amp;/g, '&')).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`);

/**
 * Where pictures may come from in the message's frame when they come through Dakiya: the picture proxy alone, not all
 * of Dakiya, so that nothing in a message (a relative address, a CSS url(), a background) can have the reader's
 * browser call Dakiya's other addresses while signed in.
 */
export const proxiedPictureSource = (origin: string) => `data: ${origin}/api/image-proxy`;

/**
 * With `proxyImages`, pictures on the web are rewritten to come through Dakiya, so the sender's server never
 * sees the reader's address. Left off where the HTML leaves Dakiya, as a quoted original in a reply does.
 */
/**
 * Whether a link is a mention of one of these addresses: a link to it written as a name after @ or +, or marked as a
 * mention by the app that wrote it (as the gateway's mentions.ts finds them).
 */
export function mentionOf(link: Element, addresses: readonly string[]): boolean {
  const target = /^mailto:([^?]+)/i.exec(link.getAttribute('href') ?? '');
  if (!target) return false;
  let address: string;
  try {
    address = decodeURIComponent(target[1]!).trim().toLowerCase();
  } catch {
    return false;
  }
  if (!addresses.includes(address)) return false;
  const marked = link.hasAttribute('data-mention') || /^OWAAM/i.test(link.id) || /mention/i.test(link.getAttribute('class') ?? '');
  return marked || /^[@+]\S/.test((link.textContent ?? '').trim());
}

/**
 * With `mentionsOf`, the mailbox's own addresses the message mentions: those mentions are marked (data-dk-me) to be
 * picked out.
 */
export function sanitizeEmailHtml(html: string, attachments: AttachmentInfo[], opts: { proxyImages?: boolean; cleanLinks?: boolean; mentionsOf?: readonly string[] } = {}): SafeHtml {
  const root = DOMPurify.sanitize(html, {
    RETURN_DOM: true,
    FORBID_TAGS: FORBIDDEN_TAGS,
    FORBID_ATTR: ['srcset', 'ping', 'action', 'formaction'],
  }) as HTMLElement;

  const inline = new Map(attachments.flatMap((a) => (a.contentId && a.dataUrl ? [[a.contentId, a.dataUrl] as const] : [])));
  let remoteImages = 0;
  for (const img of root.querySelectorAll('img')) {
    const src = img.getAttribute('src') ?? '';
    if (src.toLowerCase().startsWith('cid:')) {
      const data = inline.get(src.slice(4));
      if (data) img.setAttribute('src', data);
      else img.removeAttribute('src');
    } else if (/^(https?:)?\/\//i.test(src)) {
      remoteImages += 1;
      if (opts.proxyImages) img.setAttribute('src', proxiedPicture(src));
    } else if (!/^data:image\//i.test(src)) {
      // A relative address would be Dakiya's own, fetched as the reader; mail has no picture there.
      img.removeAttribute('src');
    }
  }
  let deceptiveLinks = 0;
  let cleanedLinks = 0;
  for (const link of root.querySelectorAll('a[href]')) {
    link.setAttribute('target', '_blank');
    link.setAttribute('rel', 'noopener noreferrer nofollow');
    let href = link.getAttribute('href') ?? '';
    // Tracking codes come off the link before it is shown or opened.
    if (opts.cleanLinks) {
      const clean = withoutTracking(href);
      if (clean.removed > 0) {
        href = clean.href;
        link.setAttribute('href', href);
        cleanedLinks += 1;
      }
    }
    // Hovering any link shows where it really goes.
    if (/^https?:/i.test(href)) link.setAttribute('title', href);
    if (linkDeceives(link.textContent ?? '', href)) deceptiveLinks += 1;
    if (opts.mentionsOf?.length && mentionOf(link, opts.mentionsOf)) link.setAttribute('data-dk-me', '');
  }
  return { body: root.innerHTML, remoteImages, deceptiveLinks, cleanedLinks };
}

/** The opposite of a `#rrggbb` colour, or undefined for any other notation. */
export function invertHex(color: string): string | undefined {
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim())?.[1];
  if (!hex) return undefined;
  const inverted = (0xffffff ^ parseInt(hex, 16)).toString(16).padStart(6, '0');
  return `#${inverted}`;
}

export interface EmailDocumentOptions {
  allowImages: boolean;
  /** Page and text colour the message is drawn with. */
  background: string;
  text: string;
  /**
   * Mail is written for a light page. With this set, the whole message is
   * colour-inverted so it reads light-on-dark, and pictures are inverted back
   * so they keep their real colours. `background` and `text` are then the
   * colours wanted after inversion.
   */
  darken: boolean;
  /** Size of the message's base text, in pixels. */
  fontSize?: number;
  /** Where allowed pictures may come from, as a CSP source list; by default anywhere on the web. */
  imageSource?: string;
}

/** The complete document for the frame. Remote images load only when `allowImages` is set. */
export function emailDocument(body: string, opts: EmailDocumentOptions): string {
  const imgSrc = opts.allowImages ? (opts.imageSource ?? 'data: https: http:') : 'data:';
  const flip = 'filter:invert(1) hue-rotate(180deg)';
  const background = opts.darken ? (invertHex(opts.background) ?? '#ffffff') : opts.background;
  const text = opts.darken ? (invertHex(opts.text) ?? '#000000') : opts.text;
  const page = opts.darken
    ? `html{background:${background};${flip}}body{color:${text}}img,video{${flip}}`
    : `html{background:${background}}body{padding:22px 26px;color:${text}}@media (max-width:520px){body{padding:14px}}`;
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src ${imgSrc}">
<base target="_blank">
<style>
html,body{margin:0}
/* The frame is sized to its content and the page does the scrolling, so it must never scroll vertically itself. */
html{overflow-x:auto!important;overflow-y:hidden!important}
body{font:${opts.fontSize ?? 15}px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;overflow-wrap:anywhere}
${page}
img{max-width:100%;height:auto}
table{max-width:100%}
pre{white-space:pre-wrap}
blockquote{margin:0 0 0 .8em;padding-left:.8em;border-left:2px solid currentColor;opacity:.8}
/* A mention of the reader, picked out as a highlighter would. */
a[data-dk-me]{background:#fde68a;color:#3d2e00!important;border-radius:4px;padding:0 3px;font-weight:600;text-decoration:none}
</style></head><body>${body}</body></html>`;
}
