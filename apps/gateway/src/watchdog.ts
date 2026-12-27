import { Worker } from 'node:worker_threads';

/**
 * Ends the process when it has stood still for two minutes, so that systemd starts it again: something that never comes
 * to an end holds everyone's mail up, and looks to systemd like a server at work. Watched from a thread of its own, which
 * goes on when the server does not. It counts its own looks, not the clock, so a machine put to sleep is not mistaken for it.
 */
export function startWatchdog(lookMs = 5000, still = 24): () => void {
  const beat = new Int32Array(new SharedArrayBuffer(4));
  const timer = setInterval(() => Atomics.add(beat, 0, 1), Math.min(1000, lookMs / 2));
  timer.unref();
  const worker = new Worker(
    `const { workerData } = require('node:worker_threads');
    let last = -1, same = 0;
    setInterval(() => {
      const now = Atomics.load(workerData.beat, 0);
      same = now === last ? same + 1 : 0;
      last = now;
      if (same < workerData.still) return;
      require('node:fs').writeSync(2, 'Dakiya stood still and is ended, to be started again\\n');
      process.kill(process.pid, 'SIGKILL');
    }, workerData.lookMs);`,
    { eval: true, workerData: { beat, lookMs, still } },
  );
  worker.unref();
  return () => {
    clearInterval(timer);
    void worker.terminate();
  };
}
