import { useDismissFollowUp, useFollowUps } from '../lib/api';
import { longTime } from '../lib/format';
import { t } from '../lib/i18n';

/**
 * Above the inbox: sent messages that have had no answer in the time their writer chose, each to open (and
 * write again) or to put away. An answer arriving in the conversation takes the reminder away by itself.
 */
export function FollowUpStrip({ enabled, onOpen }: { enabled: boolean; onOpen: (emailId: string) => void }) {
  const followUps = useFollowUps(enabled).data ?? [];
  const dismiss = useDismissFollowUp();
  if (!enabled || followUps.length === 0) return null;
  return (
    <section aria-label={t('No reply yet')} className="mx-4 mb-2 flex flex-none flex-col divide-y divide-line overflow-hidden rounded-[10px] border border-line-strong">
      {followUps.map((followUp) => (
        <div key={followUp.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2 pr-1.5 pl-3 text-[13px]">
          <span className="min-w-0 flex-1">
            <span className="text-fg-3">{t('No reply yet:')} </span>
            <span className="font-medium text-fg">{followUp.subject || t('(no subject)')}</span>
            <span className="text-fg-3">
              {t('to {to}, sent {value}', { to: followUp.to, value: longTime(followUp.sentAt) })}
            </span>
          </span>
          {followUp.emailId && (
            <button type="button" onClick={() => onOpen(followUp.emailId!)} className="h-7 flex-none rounded-md px-2 text-fg-2 hover:bg-hover hover:text-fg">
              {t('Open')}
            </button>
          )}
          <button
            type="button"
            disabled={dismiss.isPending}
            onClick={() => dismiss.mutate(followUp.id)}
            title={t('Put this reminder away')}
            className="h-7 flex-none rounded-md px-2 text-fg-2 hover:bg-hover hover:text-fg"
          >
            {t('Done')}
          </button>
        </div>
      ))}
    </section>
  );
}
