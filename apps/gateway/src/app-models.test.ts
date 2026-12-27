import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { androidRoot, fieldsOf, hasAndroid, skipPhone, interfaces, type Kind, topLevel, tsKind, withoutComments, aliases, block } from './testing/shared-types.js';

/**
 * The phone app's copies of the server's JSON (api/Models.kt in the dakiya-android repository) against the types the server and the
 * web app share (packages/shared). The phone ignores what it does not know, so a field renamed or retyped on the
 * server would leave it showing a blank or a default with nothing failing; and a field it requires that the server
 * may leave out makes the whole reply unreadable. A Kotlin class is compared with the shared type of the same name,
 * and from there with the types of their fields alike, and the pairs named in PAIRS.
 */

const root = join(import.meta.dirname, '../../..');

/** Phone classes named apart from the shared type they read. */
const PAIRS: Record<string, string[]> = {
  SyncSource: ['ContactSource', 'CalendarSource'],
  ContactBook: ['AddressBook'],
  AgentKey: ['AgentToken'],
  TemporaryAddress: ['MailcowAlias'],
  ActivityResponse: ['SecurityActivity'],
  ApiErrorBody: ['ApiError'],
  MicrosoftStart: ['MicrosoftStartResponse'],
  MicrosoftPoll: ['MicrosoftPollResponse'],
  NewAccount: ['CreateAccountRequest'],
  AccountChange: ['UpdateAccountRequest'],
  NewIdentity: ['CreateIdentityRequest'],
  IdentityChange: ['UpdateIdentityRequest'],
  NewFolder: ['CreateFolderRequest'],
  IdsRequest: ['BulkRequest'],
  BulkMoveRequest: ['BulkRequest'],
  FolderMoveRequest: ['BulkRequest'],
  TagRequest: ['BulkRequest'],
};

/** Phone classes that share a name with a shared type but are something else, each with why. */
const NOT_SAME: Record<string, string> = {
  SmimeSigned: "a message's signature as checked (the shared SmimeStatus.signed, compared through SmimeStatus); the shared SmimeSigned is a signature made in a browser",
};

/** Fields the phone declares that the shared type does not, each with why. Kotlin class.field. */
const PHONE_ONLY: Record<string, string> = {
  'PhoneNotification.user': 'set by the app from the Firebase message, saying which sign-in on the phone it is for',
  'AutoReplyInput.applyToAll': 'sent for the reply shared by every account, which the server takes beside AutoReplyInput; the web adds it the same way',
};

/** What the phone sends rather than reads: a field it always sends may be one the server lets be left out. */
const isRequest = (name: string) => /(Input|Request)$/.test(name);


// ---- The phone's classes ----

const kotlin = hasAndroid ? withoutComments(readFileSync(join(androidRoot, 'app/src/main/java/email/dakiya/android/api/Models.kt'), 'utf8')) : '';
interface KField { name: string; type: string; nullable: boolean; defaulted: boolean }
const classes = new Map<string, KField[]>();
for (const m of kotlin.matchAll(/@Serializable[\s\S]{0,80}?data class (\w+)\s*\(/g)) {
  if (m[0].slice(13).includes('@Serializable')) continue;
  const params = topLevel(block(kotlin, m.index + m[0].length - 1), ',').flatMap((param): KField[] => {
    if (/@Transient\b/.test(param)) return [];
    const serial = /@SerialName\("([^"]+)"\)/.exec(param)?.[1];
    const p = /(?:val|var)\s+(\w+)\s*:\s*([^=]+?)\s*(=\s*[\s\S]*)?$/.exec(param.replace(/@\w+(\([^)]*\))?\s*/g, ''));
    if (!p) return [];
    const type = p[2]!.trim();
    return [{ name: serial ?? p[1]!, type: type.replace(/\?$/, ''), nullable: type.endsWith('?'), defaulted: Boolean(p[3]) }];
  });
  classes.set(m[1]!, params);
}
const enums = new Set([...kotlin.matchAll(/enum class (\w+)/g)].map((m) => m[1]!));

function ktKind(type: string): { kind: Kind; inner?: string } {
  if (type === 'String' || enums.has(type)) return { kind: 'string' };
  if (/^(Int|Long|Double|Float|Short)$/.test(type)) return { kind: 'number' };
  if (type === 'Boolean') return { kind: 'boolean' };
  const list = /^(?:List|Set|Collection)<(.+)>$/.exec(type);
  if (list) return { kind: 'list', inner: list[1]!.replace(/\?$/, '') };
  if (/^Map</.test(type) || classes.has(type)) return { kind: 'object', inner: type };
  return { kind: 'unknown' };
}

// ---- Comparing ----

interface Problem { where: string; problem: string }
function compare(): { problems: Problem[]; compared: Set<string> } {
  const problems: Problem[] = [];
  const compared = new Set<string>();
  /** Phone class, shared type, and whether the phone sends it (as do the parts of what it sends). */
  const queue: [string, string, boolean][] = [];
  /** Fields not found, with the shared types looked in: one class may read two shapes (an account's reply and the one for all). */
  const missing = new Map<string, string[]>();
  const found = new Set<string>();
  for (const name of classes.keys()) if ((interfaces.has(name) || aliases.has(name)) && !(name in NOT_SAME)) queue.push([name, name, isRequest(name)]);
  for (const [k, ts] of Object.entries(PAIRS)) for (const t of ts) queue.push([k, t, isRequest(k) || isRequest(t)]);
  while (queue.length) {
    const [k, t, sent] = queue.shift()!;
    const key = `${k}=${t}`;
    if (compared.has(key)) continue;
    compared.add(key);
    const tsFields = fieldsOf(t);
    if (!tsFields) continue;
    for (const field of classes.get(k)!) {
      const where = `${k}.${field.name}`;
      const theirs = tsFields.filter((f) => f.name === field.name);
      if (theirs.length > 0) found.add(where);
      if (theirs.length === 0) {
        if (!(where in PHONE_ONLY)) missing.set(where, [...(missing.get(where) ?? []), t]);
        continue;
      }
      // An optional field read as required: a reply without it cannot be read at all.
      if (!sent && theirs.every((f) => f.optional || /\bnull\b|\bundefined\b/.test(f.type)) && !field.nullable && !field.defaulted) {
        problems.push({ where, problem: `required on the phone, but ${t}.${field.name} may be left out` });
      }
      const mine = ktKind(field.type);
      const shared = tsKind(theirs[0]!.type);
      if (mine.kind === 'unknown' || shared.kind === 'unknown') continue;
      if (mine.kind !== shared.kind) {
        problems.push({ where, problem: `a ${mine.kind} on the phone, a ${shared.kind} in ${t} (${theirs[0]!.type})` });
        continue;
      }
      // Follow into what it holds: a class against an interface, items against items.
      let kInner = mine.inner;
      let tInner = shared.inner;
      if (mine.kind === 'list' && kInner && tInner) {
        const a = ktKind(kInner);
        const b = tsKind(tInner);
        if (a.kind !== 'unknown' && b.kind !== 'unknown' && a.kind !== b.kind) problems.push({ where, problem: `a list of ${a.kind} on the phone, of ${b.kind} in ${t}` });
        kInner = a.inner;
        tInner = b.inner;
      }
      if (kInner && tInner && classes.has(kInner) && !tInner.startsWith('Record<')) queue.push([kInner, tInner, sent]);
    }
  }
  for (const [where, looked] of missing) if (!found.has(where)) problems.push({ where, problem: `not in the shared ${looked.join(' or ')}` });
  return { problems, compared };
}

describe.skipIf(skipPhone)("the phone's copies of the server's JSON", () => {
  it('are read from both sides', () => {
    expect(classes.size).toBeGreaterThan(200);
    expect(interfaces.size).toBeGreaterThan(100);
    expect(fieldsOf('Account')!.map((f) => f.name)).toEqual(expect.arrayContaining(['id', 'address', 'signInRefused', 'access']));
    expect(classes.get('Account')!.map((f) => f.name)).toEqual(expect.arrayContaining(['id', 'address']));
  });

  it('match the shared types field by field', () => {
    const { problems, compared } = compare();
    process.stderr.write(`compared ${compared.size} pairs; not compared: ${[...classes.keys()].filter((k) => ![...compared].some((c) => c.startsWith(`${k}=`))).join(', ')}\n`);
    expect(problems.map((p) => `${p.where}: ${p.problem}`)).toEqual([]);
  });

  it('lists only what is still there', () => {
    const stale = [
      ...Object.entries(PAIRS).flatMap(([k, ts]) => ts.filter((t) => !classes.has(k) || !fieldsOf(t)).map((t) => `${k}=${t}`)),
      ...Object.keys(NOT_SAME).filter((k) => !classes.has(k) || !fieldsOf(k)),
      ...Object.keys(PHONE_ONLY).filter((where) => {
        const [k, f] = where.split('.') as [string, string];
        return !classes.get(k)?.some((x) => x.name === f);
      }),
    ];
    expect(stale).toEqual([]);
  });
});
