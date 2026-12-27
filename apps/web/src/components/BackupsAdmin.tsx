import { allows, type BackupCopy, type BackupOverview, type BackupRun, type User } from '@dakiya/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { request } from '../lib/api';
import { dayAndTime, deviceTimeZone, storageSize } from '../lib/format';
import { t, tn } from '../lib/i18n';
import { StateDot } from './AdminOverview';
import { Card, CardRow, GroupHeading } from './settings-ui';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';

const KEY = ['admin', 'backups'];
/** How the server's backups stand, asked again every few seconds while one is being made. */
export const useBackups = (enabled = true) =>
  useQuery({
    queryKey: KEY,
    queryFn: () => request<BackupOverview>('GET', '/api/admin/settings/backups'),
    enabled,
    refetchInterval: (query) => (query.state.data?.running ? 3000 : false),
  });

const when = (iso: string) => dayAndTime(new Date(iso));
const KINDS: Record<BackupRun['kind'], string> = {
  nightly: t('Nightly'),
  asked: t('Asked for here'),
  upgrade: t('Before an upgrade'),
  manual: t('By a command on the server'),
};
const input = 'h-9 min-w-0 rounded-[9px] border border-line-strong bg-panel-2 px-2.5 text-[13px] text-fg outline-none focus:border-fg-3 disabled:opacity-60';
const code = 'overflow-x-auto rounded-lg border border-line bg-panel-2 px-3 py-2 font-mono text-[12px] text-fg';

function Schedule({ saved, canEdit }: { saved: BackupOverview; canEdit: boolean }) {
  const client = useQueryClient();
  const [time, setTime] = useState(saved.time);
  const [keep, setKeep] = useState(String(saved.keepDays));
  // A time is typed as one's own clock shows it, so changing it takes this device's time zone with it.
  const timeZone = time === saved.time ? saved.timeZone : deviceTimeZone();
  const days = Number(keep);
  const right = /^\d\d:\d\d$/.test(time) && Number.isInteger(days) && days >= 3 && days <= 365;
  const changed = time !== saved.time || days !== saved.keepDays;
  const save = useMutation({
    mutationFn: () => request<BackupOverview>('PUT', '/api/admin/settings/backups', { time, timeZone, keepDays: days }),
    onSuccess: (value) => client.setQueryData(KEY, value),
  });
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (right) save.mutate();
      }}
    >
      <div className="flex flex-wrap items-end gap-4">
        <label className="flex flex-col gap-[7px]">
          <span className="text-[13px] text-fg-2">{t('Every night at')}</span>
          <input type="time" required value={time} disabled={!canEdit} onChange={(e) => setTime(e.target.value)} className={input} />
        </label>
        <label className="flex flex-col gap-[7px]">
          <span className="text-[13px] text-fg-2">{t('Days to keep them (3 to 365)')}</span>
          <input type="number" required min={3} max={365} value={keep} disabled={!canEdit} onChange={(e) => setKeep(e.target.value)} className={input + ' w-[110px]'} />
        </label>
        {canEdit && (
          <PrimaryButton type="submit" disabled={!right || !changed || save.isPending}>
            {save.isPending ? t('Saving') : t('Save')}
          </PrimaryButton>
        )}
      </div>
      <p className="text-[13px] text-fg-3">
        {t('Time zone: {zone}. The next one is {when}.', { zone: timeZone, when: when(saved.next) })}
        {right && days < saved.keepDays && ' ' + t('Backups older than that are deleted after the next one.')}
      </p>
      {save.error && <ErrorNote>{save.error.message}</ErrorNote>}
    </form>
  );
}

function CopyRow({ copy }: { copy: BackupCopy }) {
  const title = copy.kind === 'fetched' ? t('Fetched by another machine') : copy.kind === 'sftp' ? t('Sent to another server, encrypted') : t('Sent to S3 storage, encrypted');
  return (
    <CardRow className="flex flex-wrap items-center gap-3">
      <StateDot state={copy.ok ? 'on' : 'problem'} />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium">{title}</span>
        {copy.place && <span className="text-[13px] break-all text-fg-3">{copy.place}</span>}
        {copy.error && <span className="text-[13px] break-words text-important">{copy.error}</span>}
      </span>
      <span className="text-[13px] text-fg-3">{copy.at ? t('Last worked {when}', { when: when(copy.at) }) : t('Has not worked yet')}</span>
    </CardRow>
  );
}

/**
 * Administration › Backups: whether they are being made, when, and how long they are kept. Putting one back, taking one
 * away and choosing where copies go are done on the server only: a backup opens everyone's mail.
 */
export function BackupsAdminPage({ me }: { me: User }) {
  const client = useQueryClient();
  const canEdit = allows(me.permissions, 'roles', 'edit');
  const query = useBackups();
  const run = useMutation({
    mutationFn: () => request<BackupOverview>('POST', '/api/admin/settings/backups/run'),
    onSuccess: (value) => client.setQueryData(KEY, value),
  });
  const data = query.data;
  if (query.error) return <ErrorNote>{query.error.message}</ErrorNote>;
  if (!data) return <p className="text-fg-3">{t('Loading')}</p>;
  if (!data.managed) return <p className="text-fg-2">{t('This Dakiya was not installed from its package, so it does not know of any backups. Whoever runs the server looks after them.')}</p>;

  const failed = data.runs.find((r) => r.ok === false);
  const status = {
    ok: { dot: 'on' as const, title: t('Backups are working') },
    none: { dot: 'attention' as const, title: t('No backup has been recorded yet') },
    overdue: { dot: 'problem' as const, title: t('The last backup is more than a day old') },
    failed: { dot: 'problem' as const, title: t('The last backup did not work') },
  }[data.state];
  return (
    <div className="flex flex-col gap-7">
      <Card>
        <CardRow className="flex flex-wrap items-center gap-3">
          <StateDot state={status.dot} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5" role="status">
            <span className="font-medium">{data.running ? t('A backup is being made') : status.title}</span>
            <span className="text-[13px] text-fg-3">
              {data.lastGood
                ? t('Last good one: {when}, {size}.', { when: when(data.lastGood.startedAt), size: storageSize(data.lastGood.bytes ?? 0) }) + (data.kept ? ' ' + tn(data.kept, 'One is kept on the server.', '{n} are kept on the server.') : '')
                : t('The first is made tonight, or now if you ask.')}
            </span>
            {data.state === 'failed' && failed?.error && <span className="text-[13px] break-words text-important">{failed.error}</span>}
          </span>
          {canEdit && (
            <GhostButton type="button" disabled={data.running || run.isPending} onClick={() => run.mutate()}>
              {data.running ? t('Backing up') : t('Back up now')}
            </GhostButton>
          )}
        </CardRow>
      </Card>
      {run.error && <ErrorNote>{run.error.message}</ErrorNote>}

      <section className="flex flex-col gap-3">
        <GroupHeading>{t('When, and for how long')}</GroupHeading>
        <Schedule key={`${data.time}/${data.timeZone}/${data.keepDays}`} saved={data} canEdit={canEdit} />
      </section>

      <section className="flex flex-col gap-3">
        <GroupHeading>{t('A second copy')}</GroupHeading>
        {data.copies.length > 0 ? (
          <Card>{data.copies.map((copy) => <CopyRow key={copy.kind} copy={copy} />)}</Card>
        ) : (
          <p className="text-fg-2">{t('Backups are only on the server\'s own disk. If the server is lost, so are they.')}</p>
        )}
        <p className="text-[13px] text-fg-3">
          {t('A copy on another machine, or in S3 storage, is set up on the server itself. A backup holds everyone\'s mail passwords and the key to them, so where it goes is not left to whoever is signed in here.')}
        </p>
        <pre className={code}>sudo dakiya-backup-copy --help</pre>
      </section>

      <section className="flex flex-col gap-3">
        <GroupHeading>{t('Latest backups')}</GroupHeading>
        {data.runs.length === 0 ? (
          <p className="text-[13px] text-fg-3">{t('Nothing has been recorded yet.')}</p>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-line">
            <table className="w-full text-left text-[13px]">
              <thead className="text-fg-3">
                <tr>
                  <th scope="col" className="px-3 py-2 font-normal">{t('When')}</th>
                  <th scope="col" className="px-3 py-2 font-normal">{t('Why')}</th>
                  <th scope="col" className="px-3 py-2 font-normal">{t('Size')}</th>
                  <th scope="col" className="px-3 py-2 font-normal">{t('How it went')}</th>
                </tr>
              </thead>
              <tbody>
                {data.runs.map((r) => (
                  <tr key={r.id} className="border-t border-line align-top">
                    <td className="px-3 py-2 whitespace-nowrap">{when(r.startedAt)}</td>
                    <td className="px-3 py-2 text-fg-2">{KINDS[r.kind]}</td>
                    <td className="px-3 py-2 whitespace-nowrap text-fg-2">{r.bytes === null ? '–' : storageSize(r.bytes)}</td>
                    <td className="px-3 py-2">
                      {r.ok === null ? t('Under way') : r.ok ? t('Worked') : <span className="break-words text-important">{r.error ? t('Failed: {reason}', { reason: r.error }) : t('Failed')}</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <GroupHeading>{t('Putting one back')}</GroupHeading>
        <p className="text-[13px] text-fg-3">{t('Done on the server, as it replaces everything in Dakiya. What is there now is kept first. Files sent as links are not in a backup; mail itself stays with each mail provider.')}</p>
        <pre className={code}>sudo dakiya-restore /var/backups/dakiya</pre>
      </section>
    </div>
  );
}
