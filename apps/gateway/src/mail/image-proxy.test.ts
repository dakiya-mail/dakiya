import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { imageProxyRoutes, pictureType } from './image-proxy.js';
import { requestPublic } from './hosts.js';
import type { Sql } from '../db.js';

vi.mock('../auth.js', () => ({
  requireUser: () => async () => {},
  fail: (reply: any, status: number, error: string, message: string) => reply.code(status).send({ error, message }),
}));
vi.mock('./hosts.js', () => ({ requestPublic: vi.fn() }));

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
afterEach(() => vi.resetAllMocks());

describe('mail image proxy', () => {
  it('recognizes generic raster files by bytes while refusing documents and incomplete signatures', () => {
    expect(pictureType('application/octet-stream', png)).toBe('image/png');
    expect(pictureType(undefined, png)).toBe('image/png');
    expect(pictureType('image/png; charset=binary', png)).toBe('image/png');
    expect(pictureType('text/html', png)).toBeUndefined();
    for (const body of [Buffer.from('<html>not an image</html>'), Buffer.from('<svg onload="alert(1)"></svg>'), png.subarray(0, 8)]) {
      expect(pictureType('application/octet-stream', body)).toBeUndefined();
    }
    expect(pictureType('binary/octet-stream', Buffer.from('ffd8ffe0', 'hex'))).toBe('image/jpeg');
    expect(pictureType('application/octet-stream', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00', 'binary'))).toBe('image/gif');
    expect(pictureType('application/octet-stream', Buffer.from('RIFF\x08\x00\x00\x00WEBPVP8 ', 'binary'))).toBe('image/webp');
  });

  it('serves an Interac-style generic PNG as an image, with the proxy protections intact', async () => {
    const app = Fastify();
    imageProxyRoutes(app, { sql: {} as Sql });
    try {
      vi.mocked(requestPublic).mockResolvedValue({status: 200, headers: {'content-type': 'application/octet-stream'}, body: png});
      const response = await app.inject('/api/image-proxy?url=https%3A%2F%2Fexample.com%2Flogo.png');
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toBe('image/png');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['content-security-policy']).toContain('sandbox');
      expect(response.rawPayload).toEqual(png);
      vi.mocked(requestPublic).mockResolvedValue({status: 200, headers: {'content-type': 'application/octet-stream'}, body: Buffer.from('<html>error page</html>')});
      expect((await app.inject('/api/image-proxy?url=https%3A%2F%2Fexample.com%2Ferror-page.png')).statusCode).toBe(404);
      vi.mocked(requestPublic).mockResolvedValue({status: 404, headers: {'content-type': 'application/octet-stream'}, body: png});
      expect((await app.inject('/api/image-proxy?url=https%3A%2F%2Fexample.com%2Fmissing.png')).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it('tries a stalling server again, but not an answer that will not change, and keeps a picture that loaded', async () => {
    const app = Fastify();
    imageProxyRoutes(app, { sql: {} as Sql, tries: { count: 3, everyMs: 5, timeoutMs: 10 } });
    try {
      const stalled = new Error('The server did not answer in time.');
      vi.mocked(requestPublic)
        .mockRejectedValueOnce(stalled)
        .mockResolvedValueOnce({ status: 503, headers: {}, body: Buffer.alloc(0) })
        .mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'image/png' }, body: png });
      const url = '/api/image-proxy?url=https%3A%2F%2Fwww.homedepot.ca%2Fsocial%2Ffacebook.png';
      expect((await app.inject(url)).statusCode).toBe(200);
      expect(vi.mocked(requestPublic)).toHaveBeenCalledTimes(3);
      expect(vi.mocked(requestPublic).mock.calls.map((call) => call[1]?.timeoutMs)).toEqual([10, 10, 10]);

      // Tries overlap: while one stalls, the next is under way, and the first picture back is used.
      vi.mocked(requestPublic).mockReset()
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValueOnce({ status: 200, headers: { 'content-type': 'image/png' }, body: png });
      const started = Date.now();
      expect((await app.inject('/api/image-proxy?url=https%3A%2F%2Fwww.homedepot.ca%2Fsocial%2Ftwitter.png')).statusCode).toBe(200);
      expect(Date.now() - started).toBeLessThan(1_000);

      // Loaded once, it shows every time after without asking the sender's server again, however it behaves.
      vi.mocked(requestPublic).mockReset().mockRejectedValue(stalled);
      const again = await app.inject(url);
      expect(again.statusCode).toBe(200);
      expect(again.rawPayload).toEqual(png);
      expect(vi.mocked(requestPublic)).toHaveBeenCalledTimes(0);

      // A picture that is not there is asked for once.
      vi.mocked(requestPublic).mockReset().mockResolvedValue({ status: 404, headers: {}, body: Buffer.alloc(0) });
      expect((await app.inject('/api/image-proxy?url=https%3A%2F%2Fexample.com%2Fgone.png')).statusCode).toBe(404);
      expect(vi.mocked(requestPublic)).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });
});
