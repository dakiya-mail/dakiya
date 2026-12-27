import { buildApp } from './app.js';
import { DEFAULT_ADMIN, defaultPasswordInUse, ensureDefaultAdmin } from './auth.js';
import { loadConfig } from './config.js';
import { pruneAuditLog } from './audit.js';
import { pruneExpired } from './housekeeping.js';
import { connect, migrate } from './db.js';
import { startWatchdog } from './watchdog.js';

const config = loadConfig();
const sql = connect(config.DATABASE_URL);
await migrate(sql);
const app = await buildApp({ config, sql });

// Something done in the background that failed with nobody waiting for it (the database out of reach for a moment, say)
// is noted. Unhandled, it would end the process, and every send, import and open browser with it.
process.on('unhandledRejection', (err) => app.log.error({ err }, 'something in the background failed'));

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    // Open mail connections and event streams can be slow to close; never let them block a restart.
    setTimeout(() => process.exit(0), 3000).unref();
    void app
      .close()
      .then(() => sql.end({ timeout: 5 }))
      .then(() => process.exit(0));
  });
}

try {
  await app.listen({ host: config.HOST, port: config.PORT });
  if (await ensureDefaultAdmin(sql, config.INITIAL_ADMIN_PASSWORD)) {
    // A password the setup made is not written to the log: it is in the settings file and was shown at install.
    app.log.warn(
      config.INITIAL_ADMIN_PASSWORD
        ? `No users existed, so an administrator was created. Sign in as "${DEFAULT_ADMIN.name}" with the password in INITIAL_ADMIN_PASSWORD (in the settings file); you will be asked to replace it at once.`
        : `No users existed, so an administrator was created. Sign in as "${DEFAULT_ADMIN.name}" with the password "${DEFAULT_ADMIN.password}"; you will be asked to replace it at once.`,
    );
  } else if (await defaultPasswordInUse(sql)) {
    app.log.warn(`The administrator "${DEFAULT_ADMIN.name}" still has the default password. Sign in and replace it.`);
  }
  startWatchdog();
  await app.importer.markInterrupted();
  app.sync.start(config.SYNC_INTERVAL_SECONDS);
  app.outbox.start(config.OUTBOX_INTERVAL_SECONDS);
  // Snoozed mail is checked as often as scheduled mail; both only need to be right to the minute.
  app.snoozer.start(config.OUTBOX_INTERVAL_SECONDS);
  // Unanswered messages are looked for once a minute; nothing about them is that urgent.
  app.followUps.start(60);
  // Trash and Spam are emptied of old mail once an hour, for accounts set to.
  app.trash.start(3600);
  // Files sent as links and protected messages are deleted once their time is up, checked once an hour.
  app.links.start();
  // Calendars from links are fetched again when their time comes, checked once a minute.
  app.feeds.start();
  // Address books kept in step elsewhere are synced every quarter of an hour, and soon after a change here.
  app.contactSync.start();
  app.calendarSync.start();
  // The audit log is trimmed to the time it is set to keep, once an hour.
  setInterval(() => void pruneAuditLog(sql).catch(() => {}), 3600_000).unref();
  // Sign-ins, links and challenges that have run out, cleared once an hour (and once now).
  const prune = () => void pruneExpired(sql).catch((err: unknown) => app.log.warn({ err }, 'expired sign-ins could not be cleared'));
  prune();
  setInterval(prune, 3600_000).unref();
  // Reminders are checked once a minute; they are timed to the minute.
  app.reminders.start(60);
  // People who sign in with the directory, checked against it every quarter of an hour.
  app.directory.start(900);
  // Phone notifications about mail since read or moved, here or in another mail app, are taken back; checked every 20 seconds.
  app.pusher.start(20);
  await app.watch.startAll();
  // Built in the background from what the database keeps; until it is ready a search looks in the database.
  void app.search?.start().catch((err: unknown) => app.log.error({ err }, 'search index could not start'));
} catch (err) {
  app.log.error(err);
  process.exit(1);
}
