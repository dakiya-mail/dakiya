import type { User } from '@dakiya/shared';
import { useQueryClient } from '@tanstack/react-query';
import { discardWaiting, sendWaiting, useOfflineStatus } from '../lib/offline';
import { usePrefs } from '../lib/prefs';
import { t, tn } from '../lib/i18n';

const button = 'h-7 flex-none rounded-md px-2 text-fg-2 hover:bg-hover hover:text-fg';

/**
 * Above the message list: that there is no connection, and messages written meanwhile waiting to be sent. One the
 * server refused when the connection came back stays here with the reason, to try again or put away.
 */
export function OfflineStrip() {
  const client = useQueryClient();
  const { online, waiting, actions } = useOfflineStatus();
  const prefs = usePrefs();
  const userId = client.getQueryData<User | null>(['me'])?.id;
  const refused = waiting.filter((item) => item.error);
  const pending = waiting.length - refused.length;
  if (online && waiting.length === 0 && actions === 0) return null;
  return (
    <section aria-label={t('Connection')} className="mx-4 mb-2 flex flex-none flex-col divide-y divide-line overflow-hidden rounded-[10px] border border-line-strong">
      {(!online || pending > 0 || actions > 0) && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-[13px]">
          <span className="min-w-0 flex-1 text-fg-2">
            {online ? t('Back online.') : prefs.offlineMail ? t('You are offline. Showing mail kept on this device.') : t('You are offline.')}
            {pending > 0 && ' ' + (online ? tn(pending, '1 message waits to be sent.', '{n} messages wait to be sent.') : tn(pending, '1 message waits to be sent when the connection is back.', '{n} messages wait to be sent when the connection is back.'))}
            {actions > 0 && ' ' + (online ? tn(actions, '1 change to your mail (moving, deleting, flags) being made on the server.', '{n} changes to your mail (moving, deleting, flags) being made on the server.') : tn(actions, '1 change to your mail (moving, deleting, flags) will be made on the server when the connection is back.', '{n} changes to your mail (moving, deleting, flags) will be made on the server when the connection is back.'))}
          </span>
        </div>
      )}
      {refused.map((item) => (
        <div key={item.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 pr-1.5 pl-3 text-[13px]">
          <span className="min-w-0 flex-1">
            <span className="text-fg-3">{t('Not sent:')} </span>
            <span className="font-medium text-fg">{item.body.subject || t('(no subject)')}</span>
            <span className="text-fg-3"> to {[...item.body.to, ...(item.body.cc ?? [])].join(', ')}. {item.error}</span>
          </span>
          <button type="button" disabled={!online || !userId} onClick={() => userId && void sendWaiting(client, userId, true)} className={button}>
            {t('Try again')}
          </button>
          <button type="button" disabled={!userId} onClick={() => userId && void discardWaiting(userId, item.id!)} className={button}>
            {t('Discard')}
          </button>
        </div>
      ))}
    </section>
  );
}
