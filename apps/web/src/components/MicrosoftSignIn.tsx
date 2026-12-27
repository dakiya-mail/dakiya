import type { MicrosoftStartResponse } from '@dakiya/shared';
import { copyText } from '../lib/clipboard';
import { useEffect, useRef, useState } from 'react';
import { ErrorNote, GhostButton, PrimaryButton } from './ui';
import { t } from '../lib/i18n';

/** Signing in with Microsoft by a code typed on Microsoft's page, while this waits. */
export function MicrosoftSignIn({ api, onDone, onCancel, address, autoStart }: {
  /** Where to start the sign-in and ask how it is going: the calendar's or the contacts'. */
  api: { start: () => Promise<MicrosoftStartResponse>; poll: (flowId: string) => Promise<{ status: 'pending' | 'connected' | 'failed'; message?: string }>; refresh: () => Promise<unknown> };
  onDone: () => void;
  onCancel: () => void;
  /** The account to sign in as, when it is known. */
  address?: string;
  /** Asks Microsoft for a code at once, rather than waiting for a click. */
  autoStart?: boolean;
}) {
  const [flow, setFlow] = useState<MicrosoftStartResponse>();
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [copied, setCopied] = useState(false);
  // Held aside so the waiting below is not started over each time this is drawn again.
  const finish = useRef(async () => {});
  finish.current = async () => {
    await api.refresh();
    onDone();
  };

  async function start() {
    setStarting(true);
    setProblem(undefined);
    try {
      setFlow(await api.start());
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t('Microsoft sign-in failed.'));
    } finally {
      setStarting(false);
    }
  }

  const started = useRef(false);
  useEffect(() => {
    if (!autoStart || started.current) return;
    started.current = true;
    void start();
    // Only once, when it first shows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!flow) return;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const check = async () => {
      try {
        const result = await api.poll(flow.flowId);
        if (stopped) return;
        if (result.status === 'connected') {
          setFlow(undefined);
          await finish.current();
          return;
        }
        if (result.status === 'failed') {
          setFlow(undefined);
          setProblem(result.message ?? t('Microsoft sign-in failed.'));
          return;
        }
      } catch (err) {
        setFlow(undefined);
        setProblem(err instanceof Error ? err.message : t('Microsoft sign-in failed.'));
        return;
      }
      timer = setTimeout(() => void check(), Math.max(flow.interval, 3) * 1000);
    };
    timer = setTimeout(() => void check(), Math.max(flow.interval, 3) * 1000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [flow]);

  if (!flow) {
    return (
      <div className="flex flex-col gap-2 py-1">
        {problem && <ErrorNote>{problem}</ErrorNote>}
        <span className="flex gap-1">
          <PrimaryButton type="button" disabled={starting} onClick={() => void start()} className="h-9">
            {starting ? t('Contacting Microsoft') : problem ? t('Try again') : t('Sign in with Microsoft')}
          </PrimaryButton>
          <GhostButton type="button" className="h-9" onClick={onCancel}>
            {t('Cancel')}
          </GhostButton>
        </span>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-3 py-1">
      <ol className="flex list-decimal flex-col gap-1.5 pl-5 text-[13px] text-fg-2">
        <li>
          {t('Open')}
          <a href={flow.verificationUri} target="_blank" rel="noopener noreferrer" className="text-fg underline underline-offset-4">
            {flow.verificationUri.replace(/^https?:\/\//, '')}
          </a>{' '}
          {t('in a new tab.')}
        </li>
        <li>{address ? t('Enter this code, sign in as {address}, and allow Dakiya your calendars and contacts.', { address }) : t('Enter this code, sign in, and allow Dakiya your calendars and contacts.')}</li>
      </ol>
      <div className="flex items-center gap-3 rounded-xl border border-line-strong px-4 py-2.5">
        <span className="flex-1 font-mono text-[20px] tracking-[0.12em] select-all">{flow.userCode}</span>
        <GhostButton type="button" className="h-9" onClick={() => void copyText(flow.userCode).then(() => setCopied(true), () => {})}>
          {copied ? t('Copied') : t('Copy')}
        </GhostButton>
      </div>
      <p role="status" className="text-[13px] text-fg-3">
        {t('Waiting for you to finish on Microsoft\'s page. This continues by itself.')}
      </p>
      <GhostButton type="button" className="self-start" onClick={onCancel}>
        {t('Cancel')}
      </GhostButton>
    </div>
  );
}
