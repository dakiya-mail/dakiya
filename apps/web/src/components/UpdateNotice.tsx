import type { HealthResponse } from '@dakiya/shared';
import { useEffect, useState } from 'react';
import { t } from '../lib/i18n';

/** The web app this page is running, by its main script's address, as the server names its builds. */
export function runningBuild(doc: Document = document): string | undefined {
  const script = doc.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]');
  return script ? new URL(script.src, location.href).pathname : undefined;
}

/** Whether the server sends a newer web app than this page runs. Unknown either way (in development), it is not. */
export const isOutOfDate = (running: string | undefined, served: string | undefined) => Boolean(running && served && running !== served);

/** How often an open page asks, besides each time it is brought back to the front. */
const EVERY_MS = 10 * 60_000;

/**
 * A quiet note when Dakiya was updated while this page was open: a page keeps running what it loaded, so a change
 * (a fix) reaches it only once it is reloaded. Shown on every screen, mail, contacts, settings or administration.
 */
export function UpdateNotice() {
  const [stale, setStale] = useState(false);
  useEffect(() => {
    const mine = runningBuild();
    if (!mine) return;
    let stopped = false;
    const check = async () => {
      try {
        const health = (await (await fetch('/api/health', { cache: 'no-store' })).json()) as HealthResponse;
        if (!stopped && isOutOfDate(mine, health.build)) setStale(true);
      } catch {
        // Offline, or the server restarting: asked again later.
      }
    };
    void check();
    const timer = setInterval(() => void check(), EVERY_MS);
    const onFront = () => document.visibilityState === 'visible' && void check();
    document.addEventListener('visibilitychange', onFront);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onFront);
    };
  }, []);
  if (!stale) return null;
  return (
    <div role="status" className="fixed top-[max(0.75rem,env(safe-area-inset-top))] left-1/2 z-50 flex max-w-[min(520px,calc(100%-32px))] -translate-x-1/2 items-center gap-3 rounded-xl bg-panel-2 py-1.5 pr-1.5 pl-4 text-[13px] text-fg-2 shadow-pop">
      <span className="min-w-0">{t('Dakiya was updated. Reload to use the new version.')}</span>
      <button type="button" onClick={() => location.reload()} className="h-8 flex-none rounded-lg bg-primary px-3 font-medium text-on-primary">
        {t('Reload')}
      </button>
    </div>
  );
}
