import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

/**
 * The policy for the web app's pages. Scripts only from Dakiya itself, plus the one small script in
 * index.html that sets the theme before the first paint, allowed by its hash. Pictures may come from
 * anywhere, because an email's pictures are shown, when the reader allows, inside a frame that inherits
 * this policy; that frame has a stricter one of its own besides. Nothing may put Dakiya in a frame.
 */
export function appPolicy(inlineScriptHashes: string[]): string {
  return [
    "default-src 'self'",
    `script-src 'self' ${inlineScriptHashes.map((hash) => `'sha256-${hash}'`).join(' ')}`.trim(),
    // Inline styles: React's style attributes, and the formatting kept in messages and signatures.
    "style-src 'self' 'unsafe-inline'",
    'img-src * data: blob:',
    "font-src 'self' data:",
    "connect-src 'self'",
    "media-src 'self' blob:",
    // PDF previews are shown from blob: addresses.
    "frame-src 'self' blob:",
    "worker-src 'self'",
    "manifest-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** The sha256 of each inline script in the built index.html, as CSP wants them. */
export function inlineScriptHashes(indexHtml: string): string[] {
  return [...indexHtml.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => createHash('sha256').update(match[1]!).digest('base64'));
}

/**
 * Headers every response carries. A response that already says its own Content-Security-Policy, such as
 * a picture served with a sandbox, keeps it. `webDist` is the built web app, when this process serves it.
 */
export function securityHeaders(app: FastifyInstance, opts: { webDist?: string | undefined; https: boolean }): void {
  const page = appPolicy(opts.webDist ? inlineScriptHashes(readFileSync(join(opts.webDist, 'index.html'), 'utf8')) : []);
  // Answers from the API are data, never a page: nothing may run in them or frame them.
  const data = "default-src 'none'; frame-ancestors 'none'";
  app.addHook('onSend', async (request, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'same-origin');
    reply.header('cross-origin-opener-policy', 'same-origin');
    reply.header('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    if (opts.https) reply.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
    if (!reply.hasHeader('content-security-policy')) reply.header('content-security-policy', request.url.startsWith('/api/') ? data : page);
    return payload;
  });
}
