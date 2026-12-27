// @vitest-environment jsdom
import { allPermissions, type Account, type Identity } from '@dakiya/shared';
import { signatureOf, type ComposeDraft } from '../lib/compose';
import { setPrefs } from '../lib/prefs';
import { Compose } from './Compose';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { describePresence, describeTeamChange, TeamPresenceLine } from './TeamBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const maya = { id: 'm', email: 'maya@acme.example' };
const sam = { id: 's', email: 'sam@acme.example' };

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const button = (text: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text)!;
async function press(text: string) {
  await act(async () => {
    button(text).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('a team conversation', () => {
  it('says who else is replying or looking at it, replying first, and nothing when nobody is', async () => {
    const rita = { id: 'r', email: 'rita@acme.example' };
    expect(describePresence([{ ...sam, state: 'replying' }, { ...maya, state: 'viewing' }, { ...rita, state: 'viewing' }])).toBe('sam is replying · maya and rita are looking at it');
    expect(describePresence([{ ...sam, state: 'viewing' }, { ...maya, state: 'viewing' }, { ...rita, state: 'viewing' }])).toBe('sam and 2 others are looking at it');
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(() => root.render(<TeamPresenceLine presence={[]} />));
    expect(document.querySelector('[role="status"]')).toBeNull();
    await act(() => root.render(<TeamPresenceLine presence={[{ ...sam, state: 'replying' }]} />));
    expect(document.querySelector('[role="status"]')!.textContent).toBe('sam is replying');
  });

  it('says what came in while a reply was written', () => {
    expect(describeTeamChange({ kind: 'message', at: '', who: 'Ana Ruiz' })).toBe('Ana Ruiz wrote again');
    expect(describeTeamChange({ kind: 'reply', at: '', who: 'sam@acme.example' })).toBe('sam replied');
  });
});

describe('a reply in a team conversation', () => {
  it('is stopped when something came in since its writer looked, says what, and sends anyway when asked', async () => {
    setPrefs({ undoSend: 'off' });
    const sends: { seen?: string }[] = [];
    vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
      if (path === '/api/auth/me') return json({ user: { id: 'm', email: 'maya@acme.example', role: 'Support', permissions: allPermissions('edit') } });
      if (path === '/api/emails/e1/team') return json({ conversationId: 'c', asOf: '2026-10-23T10:00:00.000001Z' });
      if (path === '/api/send') {
        sends.push(JSON.parse(String(init.body)) as { seen?: string });
        return sends.length === 1
          ? json({ error: 'conversation_changed', message: 'Since you started this reply, sam replied.', changes: [{ kind: 'reply', at: '2026-10-23T10:01:00Z', who: 'sam@acme.example' }], asOf: '2026-10-23T10:02:00.000001Z' }, 409)
          : json({ status: 'sent' }, 202);
      }
      return json({});
    });
    const sent = vi.fn();
    const account = { id: 'a1', address: 'help@acme.example', shared: true, kind: 'imap', smtp: { host: 'smtp.acme.example' }, imap: { host: 'imap.acme.example' } } as unknown as Account;
    const identity: Identity = { id: 'i1', accountId: 'a1', address: 'help@acme.example', displayName: 'Help', isDefault: true };
    const draft: ComposeDraft = { id: 'd1', identityId: 'i1', to: 'customer@shop.example', cc: '', bcc: '', subject: 'Re: Parcel', text: 'On its way.', html: '', attachments: [], saved: false, inReplyTo: 'e1' };
    const root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(() => root.render(<QueryClientProvider client={new QueryClient()}><Compose initial={draft} identities={[identity]} accounts={[account]} onClose={() => {}} onSent={sent} onScheduled={() => {}} onHeld={() => {}} /></QueryClientProvider>));
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));

    await press('Send');
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(sends[0]!.seen).toBe('2026-10-23T10:00:00.000001Z');
    expect(document.querySelector('[role="alert"]')!.textContent).toContain('sam replied');
    expect(sent).not.toHaveBeenCalled();

    await press('Send anyway');
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
    expect(sends[1]!.seen).toBe('2026-10-23T10:02:00.000001Z');
    expect(sent).toHaveBeenCalled();
  });
});

describe('a team mailbox signature', () => {
  it('goes on replies with the writer\'s name, as the server filled it in', () => {
    const identity: Identity = { id: 'i1', accountId: 'a1', address: 'help@acme.example', displayName: 'Help', isDefault: true, signature: 'Acme Support', replySignature: 'Maya\nAcme Support' };
    expect(signatureOf(identity)).toBe('<p>Maya<br>Acme Support</p>');
    expect(signatureOf({ ...identity, replySignature: undefined } as unknown as Identity)).toBe('<p>Acme Support</p>');
  });
});
