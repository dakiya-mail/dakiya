import type { Account } from '@dakiya/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EmailAccounts } from './SettingsDialog';

const account = (over: Partial<Account>): Account => ({
  id: over.address ?? 'a',
  kind: 'imap',
  address: 'a@example.com',
  displayName: '',
  color: '#8f8df5',
  username: 'a@example.com',
  keep: 'recent',
  loadedEmails: 10,
  serverEmails: 10,
  imap: { host: 'imap.example.com', port: 993, security: 'tls' },
  smtp: { host: 'smtp.example.com', port: 465, security: 'tls' },
  unread: 0,
  lastSyncAt: '2026-10-13T10:00:00Z',
  access: 'full',
  shared: false,
  ...over,
});

describe('Settings › Email accounts', () => {
  it('offers Reconnect for each of one’s own accounts, in words when one was signed out, and says so', () => {
    const html = renderToStaticMarkup(
      <QueryClientProvider client={new QueryClient()}>
        <EmailAccounts
          canEdit
          canRemove
          onAddAccount={() => {}}
          accounts={[
            account({ address: 'own@example.com' }),
            account({ address: 'out@outlook.com', kind: 'microsoft', signIn: 'microsoft', signInRefused: true, lastError: 'Microsoft sign-in has expired' }),
            account({ address: 'given@example.com', shared: true, access: 'send' }),
          ]}
        />
      </QueryClientProvider>,
    );
    // Two of the three are the reader's own: both can be reconnected; the one an administrator gave cannot. The one
    // signed out says it in words; the working one has a quiet icon beside Edit.
    expect(html.match(/>Reconnect</g)?.length).toBe(1);
    expect(html).toContain('title="Sign in with Microsoft again"');
    expect(html).toContain('aria-label="Enter new password: own@example.com"');
    expect(html).not.toContain('given@example.com"');
    expect(html).toContain('Signed out');
    expect(html).toContain('Microsoft sign-in has expired');
    // Check now for the two still signed in, a given one too; not for the one whose sign-in was refused.
    expect(html.match(/>Check now</g)?.length).toBe(2);
  });
});
