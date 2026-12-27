import type { BackupCopy, BackupOverview, BackupRun } from '@dakiya/shared';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from './audit.js';
import { parseBody, requireUser } from './auth.js';
import type { Config } from './config.js';
import type { Sql } from './db.js';

const DEFAULTS = { time: '03:15', timeZone: 'UTC', keepDays: 14 };
/** A backup not finished by now did not live to say so. */
const LONGEST_HOURS = 6;
/** Later than this without a good one, and a night was missed. */
const OVERDUE_HOURS = 26;

const isTimeZone = (zone: string) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
};

const settingsBody = z.object({
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be a time such as 03:15'),
  timeZone: z.string().max(64).regex(/^[A-Za-z0-9_+/-]+$/, 'is not a time zone').refine(isTimeZone, 'is not a time zone'),
  keepDays: z.number().int().min(3).max(365),
});

interface RunRow {
  id: string;
  kind: BackupRun['kind'];
  started_at: Date;
  finished_at: Date | null;
  ok: boolean | null;
  bytes: string | null;
  kept: number | null;
  error: string | null;
}

/**
 * Administration › Backups. The server neither makes nor reads backups: they hold the encryption key and everyone's
 * mail passwords, and belong to root. packaging/backup/dakiya-backup.sh makes them, takes the time and days to keep from
 * the settings, and writes down how each went; asking for one is a file it watches for. Sending copies elsewhere is set
 * up on the server only (dakiya-backup-copy), as whoever chooses where they go can read all of it.
 */
export function backupRoutes(app: FastifyInstance, { sql, config }: { sql: Sql; config: Config }): void {
  const auth = { onRequest: requireUser(sql) };
  const asked = config.BACKUP_REQUEST_FILE;

  async function overview(): Promise<BackupOverview> {
    const rows = await sql<RunRow[]>`SELECT id::text AS id, kind, started_at, finished_at, ok, bytes::text AS bytes, kept, error FROM backup_runs ORDER BY backup_runs.id DESC LIMIT 30`;
    const [good] = await sql<RunRow[]>`SELECT id::text AS id, kind, started_at, finished_at, ok, bytes::text AS bytes, kept, error FROM backup_runs WHERE ok ORDER BY backup_runs.id DESC LIMIT 1`;
    const [next] = await sql<{ at: Date }[]>`SELECT CASE WHEN backup_time_on(0) > now() THEN backup_time_on(0) ELSE backup_time_on(1) END AS at`;
    const kept = await sql<{ key: string; value: Record<string, unknown> }[]>`SELECT key, value FROM settings WHERE key IN ('backups', 'backup_copy', 'backup_fetched')`;
    const setting = (key: string) => kept.find((s) => s.key === key)?.value;
    const chosen = settingsBody.safeParse(setting('backups'));

    const now = Date.now();
    const lost = (r: RunRow) => r.ok === null && now - r.started_at.getTime() > LONGEST_HOURS * 3600_000;
    const run = (r: RunRow): BackupRun => ({
      id: r.id,
      kind: r.kind,
      startedAt: r.started_at.toISOString(),
      finishedAt: r.finished_at?.toISOString() ?? null,
      ok: lost(r) ? false : r.ok,
      bytes: r.bytes === null ? null : Number(r.bytes),
      error: r.error,
    });
    const running = Boolean(asked && existsSync(asked)) || rows.some((r) => r.ok === null && !lost(r));
    const last = rows.find((r) => r.ok !== null || lost(r));
    const state = !last
      ? 'none'
      : !last.ok
        ? 'failed'
        : now - last.started_at.getTime() > OVERDUE_HOURS * 3600_000
          ? 'overdue'
          : 'ok';

    const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
    const copies: BackupCopy[] = [];
    const sent = setting('backup_copy');
    if (sent) copies.push({ kind: sent.kind === 'sftp' ? 'sftp' : 's3', place: text(sent.place), at: text(sent.at), ok: sent.ok === true, error: text(sent.error) });
    const fetched = setting('backup_fetched');
    if (fetched) {
      const at = text(fetched.at);
      copies.push({ kind: 'fetched', place: null, at, ok: at !== null && now - new Date(at).getTime() < 2 * 86_400_000, error: null });
    }
    return {
      managed: asked !== undefined,
      ...(chosen.success ? chosen.data : DEFAULTS),
      next: next!.at.toISOString(),
      running,
      state,
      lastGood: good ? run(good) : null,
      kept: good?.kept ?? null,
      runs: rows.map(run),
      copies,
    };
  }

  app.get('/api/admin/settings/backups', auth, overview);

  app.put('/api/admin/settings/backups', auth, async (request, reply) => {
    const body = parseBody(settingsBody, request.body, reply);
    if (!body) return reply;
    await sql`INSERT INTO settings (key, value) VALUES ('backups', ${sql.json(body)}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
    await audit(sql, request.user, 'backups.changed', '', body);
    return overview();
  });

  /** Asks for one now. While one is asked for or being made, or none can be made here, asking again changes nothing: the reply says how it stands. */
  app.post('/api/admin/settings/backups/run', auth, async (request) => {
    const before = await overview();
    const [recent] = await sql`SELECT 1 FROM backup_runs WHERE started_at > now() - interval '30 seconds'`;
    if (!asked || before.running || recent) return before;
    await writeFile(asked, '', { flag: 'w' });
    await audit(sql, request.user, 'backups.asked');
    return overview();
  });
}
