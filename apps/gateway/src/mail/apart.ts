import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/**
 * Work on a file a stranger sent, done in a process of its own: a PDF or a drawing of a few kilobytes can be made to
 * take hours or gigabytes to read, and inside the server that would stop everyone's mail. Here it only ends that
 * process: at a time limit, or when it takes more memory than allowed. It is given the file and nothing else, not the
 * server's settings, whose key opens everything.
 */

const require = createRequire(import.meta.url);
const AT_ONCE = 2;
const MAY_WAIT = 200;
let working = 0;
const waiting: (() => void)[] = [];

export interface ApartLimits {
  timeoutMs: number;
  /** The most memory it may hold, in MB. */
  memoryMb: number;
}

async function residentMb(pid: number): Promise<number> {
  const statm = await readFile(`/proc/${pid}/statm`, 'utf8').catch(() => '');
  return (Number(statm.split(' ')[1] ?? 0) * 4096) / 1024 / 1024;
}

/**
 * Runs `script` (the body of an async function given `lib`, the package named, and `input`, a Buffer; what it returns, a
 * string or bytes, comes back). Undefined when it failed, or passed a limit.
 */
export async function runApart(library: string, script: string, input: Uint8Array, limits: ApartLimits): Promise<Buffer | undefined> {
  if (working >= AT_ONCE) {
    if (waiting.length >= MAY_WAIT) return undefined;
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else working += 1;
  try {
    return await run(library, script, input, limits);
  } finally {
    const next = waiting.shift();
    if (next) next();
    else working -= 1;
  }
}

function run(library: string, script: string, input: Uint8Array, limits: ApartLimits): Promise<Buffer | undefined> {
  const code = `
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const lib = await import(${JSON.stringify(pathToFileURL(require.resolve(library)).href)});
    const out = await (async (lib, input) => { ${script} })(lib, Buffer.concat(chunks));
    process.stdout.write(out, () => process.exit(0));`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`--max-old-space-size=${limits.memoryMb}`, '--input-type=module', '-e', code], { env: {}, stdio: ['pipe', 'pipe', 'ignore'] });
    const out: Buffer[] = [];
    const stop = () => child.kill('SIGKILL');
    const timer = setTimeout(stop, limits.timeoutMs);
    // Memory for files is outside what Node limits by itself, so it is looked at as it grows.
    const watch = setInterval(() => {
      if (child.pid) void residentMb(child.pid).then((mb) => mb > limits.memoryMb && stop());
    }, 50);
    const done = (value: Buffer | undefined) => {
      clearTimeout(timer);
      clearInterval(watch);
      resolve(value);
    };
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.on('error', () => done(undefined));
    child.on('close', (status) => done(status === 0 ? Buffer.concat(out) : undefined));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}
