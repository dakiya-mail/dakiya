// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AiMenu } from './AiMenu';
import { Compose } from './Compose';
import type { ComposeDraft } from '../lib/compose';
import { HelpMeWrite } from './HelpMeWrite';
import { useMessageAi } from './MessageAi';
import type { EditorHandle } from './RichEditor';
import { SubjectSparkle } from './SubjectSparkle';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What was asked of the stand-in server, and how it answers each path. */
let asked: { path: string; body: Record<string, unknown> }[] = [];
let answers: Record<string, unknown> = {};

beforeEach(() => {
  asked = [];
  answers = {};
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    asked.push({ path, body: init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
    return new Response(JSON.stringify(answers[path] ?? {}), { status: 200, headers: { 'content-type': 'application/json' } });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function show(ui: ReactNode) {
  const root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(() => root.render(<QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>));
}
const button = (name: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name || b.getAttribute('aria-label') === name)!;
/** Clicks, then lets the request and its answer finish. */
async function press(name: string) {
  await act(async () => {
    button(name).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
async function type(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(() => {
    // As typing does: React reads the value through the element's own setter.
    const kind = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
    Object.getOwnPropertyDescriptor(kind.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** A subject line with its sparkle, keeping the subject as Compose does. */
function Subject({ start, body }: { start: string; body: string }) {
  const [subject, setSubject] = useState(start);
  return (
    <>
      <output>{subject}</output>
      <SubjectSparkle subject={subject} onSubject={setSubject} bodyText={() => body} />
    </>
  );
}
const subjectShown = () => document.querySelector('output')!.textContent;

describe('the subject sparkle', () => {
  it('writes a subject from the message when there is none, and Undo empties it again', async () => {
    answers['/api/ai/subject'] = { subject: 'Moving our call to Friday' };
    await show(<Subject start="" body="Hi Sam, can we move our call to Friday?" />);
    await press('Write a subject with AI, from the message');
    expect(asked).toEqual([{ path: '/api/ai/subject', body: { text: 'Hi Sam, can we move our call to Friday?' } }]);
    expect(subjectShown()).toBe('Moving our call to Friday');
    await press('Undo');
    expect(subjectShown()).toBe('');
  });

  it('improves a subject already typed, sending it along, and Undo puts it back', async () => {
    answers['/api/ai/subject'] = { subject: 'Meeting about the construction project' };
    await show(<Subject start="Meeting Contruction" body="I would like to meet about construction." />);
    await press('Improve the subject with AI, from the message');
    expect(asked[0]!.body).toEqual({ text: 'I would like to meet about construction.', subject: 'Meeting Contruction' });
    expect(subjectShown()).toBe('Meeting about the construction project');
    await press('Undo');
    expect(subjectShown()).toBe('Meeting Contruction');
  });

  it('asks for the message first, and sends nothing, when nothing is written', async () => {
    await show(<Subject start="" body="   " />);
    await press('Write a subject with AI, from the message');
    expect(asked).toEqual([]);
    expect(document.body.textContent).toContain('Write the message first');
  });
});

/** An editor holding plain text, as RichEditor's handle gives it. */
function editorWith(text: string) {
  const held = { text };
  const handle = { bodyText: () => held.text, setBody: (html: string) => (held.text = html) } as unknown as EditorHandle;
  return { held, ref: { current: handle } };
}

describe('rewriting the message', () => {
  it('sends the text only, never the subject, and puts the answer in its place', async () => {
    answers['/api/ai/rewrite'] = { text: 'Could we move it to Friday?', subject: 'Not for the subject line' };
    const editor = editorWith('can we move it');
    await show(<AiMenu editor={editor.ref} disabled={false} />);
    await press('Rewrite with AI');
    await press('Shorter');
    expect(asked).toEqual([{ path: '/api/ai/rewrite', body: { text: 'can we move it', how: 'shorter' } }]);
    expect(editor.held.text).toContain('Could we move it to Friday?');
  });
});

describe('Help me write', () => {
  async function write(subject: string, onSubject: (s: string) => void) {
    answers['/api/ai/write'] = { text: 'Hi Sam, could we move our call to Friday?', subject: 'Moving our call' };
    const editor = editorWith('');
    await show(<HelpMeWrite editor={editor.ref} subject={subject} to="sam@example.com" disabled={false} onSubject={onSubject} />);
    await press('Help me write');
    await type(document.querySelector<HTMLTextAreaElement | HTMLInputElement>('textarea, input')!, 'ask sam to move the call to friday');
    await act(async () => {
      document.querySelector('form')!.requestSubmit();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return editor;
  }

  it('fills an empty subject with the one written for a new message', async () => {
    const onSubject = vi.fn();
    const editor = await write('', onSubject);
    expect(asked[0]!.body).toMatchObject({ instructions: 'ask sam to move the call to friday', to: ['sam@example.com'], suggestSubject: true });
    expect(onSubject).toHaveBeenCalledWith('Moving our call');
    expect(editor.held.text).toContain('could we move our call to Friday?');
  });

  it('leaves a subject already typed alone, and does not ask for one', async () => {
    const onSubject = vi.fn();
    await write('Our call', onSubject);
    expect(asked[0]!.body).toMatchObject({ subject: 'Our call' });
    expect(asked[0]!.body.suggestSubject).toBeUndefined();
    expect(onSubject).not.toHaveBeenCalled();
  });
});

describe('Compose', () => {
  const draft = (over: Partial<ComposeDraft>): ComposeDraft => ({ id: 'd1', identityId: undefined, to: '', cc: '', bcc: '', subject: '', text: '', html: '', attachments: [], saved: false, ...over });
  async function open(over: Partial<ComposeDraft>) {
    answers['/api/ai'] = { available: true, provider: 'anthropic', remaining: 50 };
    await show(<Compose initial={draft(over)} identities={[]} accounts={[]} onClose={() => {}} onSent={() => {}} onScheduled={() => {}} onHeld={() => {}} />);
    // The AI status arrives, as from the server.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  }
  const sparkle = () => document.querySelector('[aria-label$="with AI, from the message"]');

  it('offers the subject sparkle on a new message', async () => {
    await open({});
    expect(sparkle()).not.toBeNull();
  });

  it('offers no subject sparkle on a reply, which keeps its subject', async () => {
    await open({ inReplyTo: 'e1', subject: 'Re: Lunch' });
    expect(document.querySelector('[aria-label="Help me write"]')).not.toBeNull();
    expect(sparkle()).toBeNull();
  });
});

/** An open message's AI help, placed as the message view places it: the sparkle in its header, the answers above it. */
function OpenMessage({ id }: { id: string }) {
  const { menu, panels } = useMessageAi(id);
  return (
    <>
      <header>{menu}</header>
      {panels}
    </>
  );
}
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, value);
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('AI help with an open message', () => {
  beforeEach(() => {
    answers['/api/ai'] = { available: true, provider: 'anthropic', remaining: 10 };
  });

  it('offers nothing when AI help is off', async () => {
    answers['/api/ai'] = { available: false };
    await show(<OpenMessage id="m1" />);
    await settle();
    expect(document.querySelector('[aria-label="AI help"]')).toBeNull();
  });

  it('keeps Summarise and Translate behind the sparkle until it is opened', async () => {
    await show(<OpenMessage id="m1" />);
    await settle();
    expect(button('AI help')).toBeDefined();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await press('AI help');
    expect([...document.querySelectorAll('[role="menuitem"]')].map((b) => b.textContent)).toEqual(['Summarise', 'Translate']);
  });

  it('summarises in the reader\'s language, and the summary closes', async () => {
    answers['/api/ai/summary'] = { summary: '- The order arrives today.' };
    await show(<OpenMessage id="m1" />);
    await settle();
    await press('AI help');
    await press('Summarise');
    expect(asked.find((a) => a.path === '/api/ai/summary')!.body).toEqual({ emailId: 'm1', language: 'English' });
    expect(document.querySelector('[aria-label="Summary"]')!.textContent).toContain('- The order arrives today.');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    await press('Close');
    expect(document.querySelector('[aria-label="Summary"]')).toBeNull();
  });

  it('translates into the reader\'s language, again into another chosen, and says when it is already in that one', async () => {
    answers['/api/ai/translate'] = { from: 'French', subject: 'Our call', text: 'Can we move it to Friday?' };
    await show(<OpenMessage id="m1" />);
    await settle();
    await press('AI help');
    await press('Translate');
    const panel = () => document.querySelector('[aria-label="Translation"]')!;
    expect(asked.filter((a) => a.path === '/api/ai/translate').map((a) => a.body)).toEqual([{ emailId: 'm1', language: 'English' }]);
    expect(panel().textContent).toContain('Translated from French by AI.');
    expect(panel().textContent).toContain('Our call');
    expect(panel().textContent).toContain('Can we move it to Friday?');

    answers['/api/ai/translate'] = { from: 'Spanish', same: true };
    await choose(panel().querySelector('select')!, 'Spanish');
    expect(asked.filter((a) => a.path === '/api/ai/translate').at(-1)!.body).toEqual({ emailId: 'm1', language: 'Spanish' });
    expect(panel().textContent).toContain('It is already in Spanish.');
    expect(panel().textContent).not.toContain('Our call');
    // Asked again from the sparkle, it keeps the language chosen.
    await press('AI help');
    await press('Translate');
    expect(asked.filter((a) => a.path === '/api/ai/translate').at(-1)!.body).toEqual({ emailId: 'm1', language: 'Spanish' });
  });
});

describe('sorting with AI', () => {
  it('offers the tags that fit beside the folder, tags first and then moves, leaving off any the reader unticks', async () => {
    const { AiSortDialog } = await import('./AiSortDialog');
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) { this.open = true; };
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new Event('close')); };
    answers['/api/ai/sort'] = { suggestions: [
      { emailId: 'e1', mailboxId: 'm2', tags: ['trips', 'receipts'], reason: 'a booking' },
      { emailId: 'e2', tags: ['receipts'], reason: 'a receipt' },
    ] };
    answers['/api/tags'] = { tags: [{ id: 'g1', name: 'Trips', keyword: 'trips', color: '#6fb1ff' }, { id: 'g2', name: 'Receipts', keyword: 'receipts', color: '#58b368' }] };
    answers['/api/emails/bulk'] = { done: 1, skipped: 0 };
    const email = (id: string, subject: string) => ({ id, accountId: 'a1', mailboxId: 'm1', threadId: id, from: [], to: [], subject, preview: '', receivedAt: '2026-10-20T10:00:00Z', isUnread: false, isFlagged: false, hasAttachment: false, attachmentNames: [], isImportant: false });
    const done = vi.fn();
    await show(<AiSortDialog emails={[email('e1', 'Flight'), email('e2', 'Order')]} mailboxes={[{ id: 'm2', accountId: 'a1', path: 'Travel', name: 'Travel', delimiter: '/', totalEmails: 0, unreadEmails: 0 }]} onDone={done} onClose={() => {}} />);
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(document.body.textContent).toContain('To Travel');
    // Trips is left off the flight; Receipts stays on both.
    await press('Trips');
    asked = [];
    await press('File 2');
    const bulk = asked.filter((a) => a.path === '/api/emails/bulk').map((a) => a.body);
    expect(bulk).toEqual([{ ids: ['e1', 'e2'], tags: { add: ['receipts'] } }, { ids: ['e1'], move: { mailboxId: 'm2' } }]);
    expect(done).toHaveBeenCalledWith({ moved: 1, tagged: 2 });
  });
});
