import type { SenderPictureSource, SmimeOverview, SmimeSigned, PermissionArea } from '@dakiya/shared';
import { allows } from '@dakiya/shared';
import type {
  TeamInfo,
  Attribution,
  PresenceResponse,
  Account,
  AccountStorage,
  AttachmentKind,
  EventAttachment,
  ContactProvider,
  CalendarProvider,
  CalendarSource,
  ContactSource,
  NotifySettings,
  QuietHours,
  LinkSettings,
  ProtectedMessage,
  SharedFile,
  ApiError,
  AutoRepliesResponse,
  AutoReplyInput,
  AccessLevel,
  AddressBook,
  AuditEntry,
  BulkRequest,
  Calendar,
  CalendarEvent,
  CalendarImportResult,
  CalendarEventInput,
  Contact,
  ContactInput,
  BulkResponse,
  CreateAccountRequest,
  CreateFolderRequest,
  CreateIdentityRequest,
  DiscoverResponse,
  Draft,
  DraftAttachment,
  DraftInput,
  EmailDetailResponse,
  EmailListResponse,
  EmailView,
  FlagsRequest,
  Tag,
  TagsResponse,
  Group,
  Identity,
  Mailbox,
  MailImport,
  ManagedUser,
  OrgAddressBook,
  OrgCalendar,
  OrgMailbox,
  Role,
  RoleInput,
  MicrosoftPollResponse,
  LoadOlderResponse,
  MicrosoftSettings,
  ServerSearchResponse,
  UpdateAccountRequest,
  MicrosoftStartResponse,
  MoveTarget,
  RecipientSuggestion,
  Rule,
  RuleInput,
  RuleRunResponse,
  RuleCondition,
  RuleTestResult,
  SecurityActivity,
  FollowUp,
  SavedSearch,
  Passkey,
  ContactGroup,
  AppPassword,
  UnsubscribeResponse,
  SignInLimits,
  SendRequest,
  SenderEntry,
  SnoozeRequest,
  ServerEvent,
  Template,
  TemplateInput,
  UpdateIdentityRequest,
  User,
} from '@dakiya/shared';
import { browserSupportsWebAuthn, startAuthentication, startRegistration, type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { useEffect, useRef } from 'react';
import { askPassword } from './confirm-password';
import { getPrefs } from './prefs';
import { actLater, applyLocally, searchKept, type LocalChange } from './offline';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { serverText, t } from './i18n';
import { asHeader, setTabUser, switchTo, tabUser, withAs } from './sign-ins';

export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** Everything the server said, for errors that carry more than a message (CollisionError). */
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** How a Microsoft sign-in in progress stands, its message in the reader's language. */
const pollShown = <T extends object>(result: T): T => ('message' in result && typeof result.message === 'string' ? { ...result, message: serverText(result.message) } : result);

/** What a mail server's refusal of a password often means, said after it: many take only an app password once 2FA is on. */
export function withPasswordHint(message: string, refused: boolean | undefined): string {
  if (!refused) return message;
  return `${message}${/[.!?।]$/.test(message) ? '' : '.'} ${t('If this account uses two-step sign-in (2FA), it may need an app password instead of its usual one.')}`;
}

export async function request<T>(method: string, path: string, body?: unknown, opts: { keepalive?: boolean } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      credentials: 'same-origin',
      // Lets a save started as the page closes still reach the server.
      ...(opts.keepalive ? { keepalive: true } : {}),
      headers: { accept: 'application/json', ...asHeader(), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    throw new ApiRequestError(0, 'unreachable', t('Cannot reach the Dakiya server.'));
  }
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as (T & Partial<ApiError>) | null;
  if (!res.ok) {
    // Wanted again before a new way to sign in is added: asked for here, and the same request sent once more.
    if (data?.error === 'confirm_password' && (await askPassword())) return request<T>(method, path, body, opts);
    throw new ApiRequestError(res.status, data?.error ?? 'error', (data?.message ? withPasswordHint(serverText(data.message, data.template, data.vars), data.passwordRefused) : t('Request failed ({status}).', { status: res.status })), (data ?? {}) as Record<string, unknown>);
  }
  return data as T;
}

/**
 * Updates who is signed in and forgets everything cached for the previous user.
 * The `me` entry is updated in place: the screen that chooses between sign-in
 * and mail is subscribed to it, and would miss a replaced entry.
 */
function switchUser(client: QueryClient, user: User | null): void {
  client.setQueryData(['me'], user);
  client.removeQueries({ predicate: (query) => query.queryKey[0] !== 'me' });
}

/** The signed-in user, or null when there is no session. */
export function useMe() {
  return useQuery({
    queryKey: ['me'],
    queryFn: async (): Promise<User | null> => {
      try {
        return (await request<{ user: User }>('GET', '/api/auth/me')).user;
      } catch (err) {
        if (err instanceof ApiRequestError && err.status === 401) {
          // The person this tab was for signed out elsewhere: it shows whoever else is signed in here, if anyone.
          if (tabUser()) {
            setTabUser(undefined);
            return (await request<{ user: User }>('GET', '/api/auth/me').catch(() => null))?.user ?? null;
          }
          return null;
        }
        throw err;
      }
    },
    retry: false,
    staleTime: Infinity,
    // An administrator may change this user's role at any time; pick that up without a reload.
    refetchInterval: 5 * 60_000,
  });
}

/** Whether the sign-in page should offer creating a login. */
/** What the sign-in page offers: creating a login, and signing in with Google. */
function useAuthOptions() {
  return useQuery({ queryKey: ['auth-options'], queryFn: () => request<{ allowSignup: boolean; google?: boolean }>('GET', '/api/auth/options'), staleTime: 60_000 });
}

export function useSignupOpen() {
  const options = useAuthOptions();
  return { ...options, data: options.data?.allowSignup };
}

export function useGoogleSignInAvailable() {
  return useAuthOptions().data?.google ?? false;
}

/**
 * Off to Google: to sign in, or (signed in) to link a Google account to sign in with. The browser comes back to
 * Dakiya with how it went.
 */
export function useGoogleStart(purpose: 'sign-in' | 'link', add = false) {
  return useMutation({
    // Signing in, whether to keep the sign-in after the browser closes (see useSignIn).
    mutationFn: (keep: boolean | void) =>
      request<{ url: string }>('POST', purpose === 'link' ? '/api/auth/google/link' : '/api/auth/google/start', { ...(add ? { add: true } : {}), ...(purpose === 'sign-in' && keep === false ? { keep: false } : {}) }),
    onSuccess: ({ url }) => location.assign(url),
  });
}

/** After Google, the two-step code (or none, in a browser trusted after an earlier code). */
export function useGoogleFinish() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { ticket: string; code?: string; remember?: boolean }) => request<{ user: User }>('POST', '/api/auth/google/finish', body),
    // Whether it was added beside others, the page starts afresh as them.
    onSuccess: ({ user }) => signedIn(client, user, true),
  });
}

export function useGoogleUnlink() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => request<{ user: User }>('DELETE', '/api/auth/google'),
    onSuccess: ({ user }) => client.setQueryData(['me'], user),
  });
}

/** Signed in: this tab shows them. Added beside others already signed in here, the page starts afresh as them. */
function signedIn(client: QueryClient, user: User, added: boolean): void {
  if (added) return switchTo(user.id);
  setTabUser(user.id);
  switchUser(client, user);
}

export function useSignIn(mode: 'login' | 'signup', add = false) {
  const client = useQueryClient();
  return useMutation({
    // `keep: false`: signed in until the browser closes (and a day at most), not for 30 days.
    mutationFn: (body: { email: string; password: string; code?: string; remember?: boolean; keep?: boolean }) =>
      request<{ user: User }>('POST', `/api/auth/${mode}`, mode === 'login' && add ? { ...body, add: true } : body),
    onSuccess: ({ user }) => signedIn(client, user, add),
  });
}

/** Everyone signed in in this browser, in the order they were added, to switch between them. */
export function useSignIns() {
  return useQuery({
    queryKey: ['sign-ins'],
    queryFn: async () => (await request<{ signIns: { id: string; email: string; administrative: boolean; photoUrl?: string }[] }>('GET', '/api/auth/sign-ins')).signIns,
    staleTime: 30_000,
  });
}

/** Whether passkeys can be used here: the server must be reached at its own https address. */
export function usePasskeysAvailable() {
  return useQuery({
    queryKey: ['passkeys-available'],
    queryFn: async () => (await request<{ available: boolean }>('GET', '/api/auth/passkeys/available')).available && browserSupportsWebAuthn(),
    staleTime: 10 * 60_000,
  });
}

/** Signs in with a passkey: the browser asks the device, the server checks its answer. */
export function usePasskeySignIn(add = false) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (keep: boolean | void) => {
      const { options, challengeId } = await request<{ options: PublicKeyCredentialRequestOptionsJSON; challengeId: string }>('POST', '/api/auth/passkey/options', {});
      const response = await startAuthentication({ optionsJSON: options });
      return request<{ user: User }>('POST', '/api/auth/passkey/login', { challengeId, response, ...(add ? { add: true } : {}), ...(keep === false ? { keep: false } : {}) });
    },
    onSuccess: ({ user }) => signedIn(client, user, add),
  });
}

/** The user's app passwords, for phones and other apps that sign in with a password alone. */
export function useAppPasswords() {
  return useQuery({ queryKey: ['app-passwords'], queryFn: async () => (await request<{ appPasswords: AppPassword[] }>('GET', '/api/auth/app-passwords')).appPasswords });
}

export function useAppPasswordMutations() {
  const client = useQueryClient();
  const keep = ({ appPasswords }: { appPasswords: AppPassword[] }) => {
    client.setQueryData(['app-passwords'], appPasswords);
    void client.invalidateQueries({ queryKey: ['security-activity'] });
  };
  return {
    create: useMutation({ mutationFn: (name: string) => request<{ password: string; appPasswords: AppPassword[] }>('POST', '/api/auth/app-passwords', { name }), onSuccess: keep }),
    remove: useMutation({ mutationFn: (id: string) => request<{ appPasswords: AppPassword[] }>('DELETE', `/api/auth/app-passwords/${id}`), onSuccess: keep }),
  };
}

/** The signed-in user's passkeys, and adding and removing them. */
export function usePasskeys() {
  return useQuery({ queryKey: ['passkeys'], queryFn: async () => (await request<{ passkeys: Passkey[] }>('GET', '/api/auth/passkeys')).passkeys });
}

export function usePasskeyMutations() {
  const client = useQueryClient();
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: ['passkeys'] }), client.invalidateQueries({ queryKey: ['me'] }), client.invalidateQueries({ queryKey: ['security-activity'] })]);
  return {
    add: useMutation({
      mutationFn: async (name: string) => {
        const { options, challengeId } = await request<{ options: PublicKeyCredentialCreationOptionsJSON; challengeId: string }>('POST', '/api/auth/passkeys/options', {});
        const response = await startRegistration({ optionsJSON: options });
        return request<{ passkeys: Passkey[] }>('POST', '/api/auth/passkeys', { challengeId, name, response });
      },
      onSuccess: refresh,
    }),
    remove: useMutation({ mutationFn: (id: string) => request<{ passkeys: Passkey[] }>('DELETE', `/api/auth/passkeys/${encodeURIComponent(id)}`), onSuccess: refresh }),
  };
}

/**
 * Signs out the person this tab shows, leaving anyone else signed in here (the tab then shows the next of them); or,
 * with `all`, everyone.
 */
export function useSignOut() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: async (all: boolean | void) => {
      const leaving = client.getQueryData<User | null>(['me'])?.id;
      // Saying whom: a tab that never chose would otherwise sign out everyone signed in in this browser.
      await request<void>('POST', all || !leaving ? '/api/auth/logout' : `/api/auth/logout?as=${encodeURIComponent(leaving)}`, all ? { all: true } : {});
      const left = all ? [] : await request<{ signIns: { id: string }[] }>('GET', '/api/auth/sign-ins').then((r) => r.signIns).catch(() => []);
      return { leaving, left, all: all === true };
    },
    onSuccess: ({ leaving, left, all }) => {
      // Mail kept on this device for offline reading, and anything waiting to be sent, goes with the person; so do
      // S/MIME keys they kept in this browser.
      window.dispatchEvent(new CustomEvent('dakiya:signed-out', { detail: all ? undefined : leaving }));
      void import('./smime').then((smime) => smime.forgetEveryKey(all ? undefined : leaving)).catch(() => {});
      const next = left[0];
      if (next) return switchTo(next.id);
      setTabUser(undefined);
      switchUser(client, null);
    },
  });
}

export function useAccounts() {
  return useQuery({
    queryKey: ['accounts'],
    queryFn: async () => (await request<{ accounts: Account[] }>('GET', '/api/accounts')).accounts,
    // Poll quickly while a first sync is still running, slowly afterwards.
    refetchInterval: (query) =>
      query.state.data?.some((a) => !a.lastSyncAt && !a.lastError) ? 2000 : 60_000,
  });
}

export function useDiscover(organisation = false) {
  return useMutation({
    mutationFn: (address: string) => request<DiscoverResponse>('POST', organisation ? '/api/admin/mailboxes/discover' : '/api/accounts/discover', { address }),
  });
}

/** Adding a Yahoo mailbox by signing in with Yahoo: where to send the browser. It comes back to the mail. */
export const yahooApi = {
  start: (body: { address: string; displayName: string; color: string }) => request<{ url: string }>('POST', '/api/accounts/yahoo/start', body),
};

/** Adding a Gmail mailbox by signing in with Google: where to send the browser. It comes back to the mail. */
export const googleMailApi = {
  start: (body: { address: string; displayName: string; color: string }) => request<{ url: string }>('POST', '/api/accounts/google/start', body),
};

export const microsoftApi = {
  start: (body: { address: string; displayName: string; color: string }) =>
    request<MicrosoftStartResponse>('POST', '/api/accounts/microsoft/start', body),
  poll: (flowId: string) => request<MicrosoftPollResponse>('POST', '/api/accounts/microsoft/poll', { flowId }).then(pollShown),
};

/** Connects a mailbox: one's own, or with `organisation` one that an administrator will give out. */
export function useAddAccount(organisation = false) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateAccountRequest) => request<unknown>('POST', organisation ? '/api/admin/mailboxes' : '/api/accounts', body),
    onSuccess: () => Promise.all([client.invalidateQueries({ queryKey: ['accounts'] }), client.invalidateQueries({ queryKey: ['admin'] })]),
  });
}

/** Changes one of the user's own accounts. Everything is refetched: its name and colour show in many places. */
export function useUpdateAccount() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...changes }: UpdateAccountRequest & { id: string }) => request<{ account: Account }>('PATCH', `/api/accounts/${id}`, changes),
    onSuccess: () => client.invalidateQueries(),
  });
}

/** Has the mail server checked for an account now, rather than at the next round; the account comes back as it then stands. */
export function useCheckAccount() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request<{ account: Account }>('POST', `/api/accounts/${id}/sync`, {}),
    onSuccess: () => client.invalidateQueries(),
  });
}

/** Sets an account's picture, as a `data:` address, or with null takes it away. Refetches everything: it shows in many places. */
export function useAccountPhoto() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ id, photo }: { id: string; photo: string | null }) => request<{ account: Account }>('PUT', `/api/accounts/${id}/photo`, { photo }),
    onSuccess: () => client.invalidateQueries(),
  });
}

/** How full an account is on its mail server; null where the server does not say or an administrator hid it. */
export function useAccountStorage(id: string) {
  return useQuery({
    queryKey: ['accounts', id, 'storage'],
    queryFn: async () => (await request<{ storage: AccountStorage | null }>('GET', `/api/accounts/${id}/storage`)).storage,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

export function useRemoveAccount() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => request<void>('DELETE', `/api/accounts/${id}`),
    onSuccess: () => client.invalidateQueries(),
  });
}

export function useIdentities() {
  return useQuery({
    queryKey: ['identities'],
    queryFn: async () => (await request<{ identities: Identity[] }>('GET', '/api/identities')).identities,
    staleTime: 60_000,
  });
}

/** Adding, changing and removing sending addresses. Each refreshes the list the From picker uses. */
/** Addresses the account may well send from that are not sending addresses yet: Microsoft's list, and where its mail arrives. */
export function useSuggestedAddresses(accountId: string) {
  return useQuery({
    queryKey: ['suggested-addresses', accountId],
    queryFn: async () =>
      (await request<{ suggestions: { address: string; source: 'microsoft' | 'received'; messages?: number }[] }>('GET', `/api/accounts/${accountId}/suggested-addresses`)).suggestions,
    staleTime: 10 * 60_000,
  });
}

export function useIdentityMutations() {
  const client = useQueryClient();
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: ['identities'] }), client.invalidateQueries({ queryKey: ['suggested-addresses'] })]);
  return {
    create: useMutation({
      mutationFn: (body: CreateIdentityRequest) => request<{ identity: Identity }>('POST', '/api/identities', body),
      onSuccess: refresh,
    }),
    update: useMutation({
      mutationFn: ({ id, ...body }: UpdateIdentityRequest & { id: string }) =>
        request<{ identity: Identity }>('PATCH', `/api/identities/${id}`, body),
      onSuccess: refresh,
    }),
    remove: useMutation({
      mutationFn: (id: string) => request<void>('DELETE', `/api/identities/${id}`),
      onSuccess: refresh,
    }),
  };
}

/** One full message and its conversation. */
export function useEmail(id: string) {
  return useQuery({
    queryKey: ['email', id],
    queryFn: () => request<EmailDetailResponse>('GET', `/api/emails/${id}`),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** One message in full, from what is already held when it is fresh enough. For code that needs it outside a component's render. */
export function fetchEmail(client: QueryClient, id: string): Promise<EmailDetailResponse> {
  return client.fetchQuery({ queryKey: ['email', id], queryFn: () => request<EmailDetailResponse>('GET', `/api/emails/${id}`), staleTime: 5 * 60_000 });
}

/** After anything that changes mail on the server, lists and badges are refetched. */
function useMailMutation<T, R = unknown>(mutationFn: (input: T) => Promise<R>) {
  const client = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: () =>
      Promise.all([
        client.invalidateQueries({ queryKey: ['emails'] }),
        client.invalidateQueries({ queryKey: ['accounts'] }),
        client.invalidateQueries({ queryKey: ['email'] }),
        client.invalidateQueries({ queryKey: ['drafts'] }),
        client.invalidateQueries({ queryKey: ['mailboxes'] }),
      ]),
  });
}

/**
 * A change to mail that can be made with no connection: it shows at once, waits in the browser, and is made on the
 * server when the connection is back. Its result is then `queued` stands in for the server's answer.
 */
function useOfflineMailMutation<T, R>(path: (input: T) => string, body: (input: T) => unknown, change: (input: T) => LocalChange, queued: R) {
  const client = useQueryClient();
  return useMutation({
    // Run with no connection too, to be kept for later: by default it would wait, neither done nor kept.
    networkMode: 'always',
    mutationFn: async (input: T): Promise<R & { waiting?: true }> => {
      try {
        return await request<R & { waiting?: true }>('POST', path(input), body(input));
      } catch (err) {
        if (!(err instanceof ApiRequestError && err.status === 0)) throw err;
        await actLater(client, { method: 'POST', path: path(input), body: body(input) }, change(input));
        return { ...queued, waiting: true };
      }
    },
    // Shown at once, before the mail server has answered: a message opened is no longer bold, one archived is gone.
    // If the server refuses, the lists are fetched again and show what is really there.
    onMutate: async (input: T) => {
      await client.cancelQueries({ queryKey: ['emails'] });
      applyLocally(client, change(input));
    },
    onError: () => Promise.all(['emails', 'email'].map((key) => client.invalidateQueries({ queryKey: [key] }))),
    onSuccess: (result) =>
      result?.waiting
        ? undefined
        : Promise.all(['emails', 'accounts', 'email', 'drafts', 'mailboxes'].map((key) => client.invalidateQueries({ queryKey: [key] }))),
  });
}

export function useSetFlags() {
  return useOfflineMailMutation(({ id }: FlagsRequest & { id: string }) => `/api/emails/${id}/flags`, ({ id: _id, ...flags }) => flags, ({ id, ...flags }) => ({ ids: [id], flags }), undefined as void);
}

export function useMove() {
  return useOfflineMailMutation(({ id }: { id: string; to: MoveTarget }) => `/api/emails/${id}/move`, ({ to }) => ({ to }), ({ id }) => ({ ids: [id], gone: true as const }), undefined as void);
}

/** Hides messages until a time, or brings them back at once with `until: null`. */
export function useSnooze() {
  return useOfflineMailMutation(() => '/api/emails/snooze', (body: SnoozeRequest) => body, (body) => (body.until ? { ids: body.ids, gone: true as const } : { ids: [], gone: true as const }), { done: 0 });
}

/** Mutes or unmutes the conversation a message is in, for the signed-in reader. */
export function useMute() {
  return useMailMutation(({ id, muted }: { id: string; muted: boolean }) => request<void>('POST', `/api/emails/${id}/mute`, { muted }));
}

/** Keeps the reader's own note on a message; an empty note removes it. */
export function useNote() {
  return useMailMutation(({ id, note }: { id: string; note: string }) => request<void>('PUT', `/api/emails/${id}/note`, { note }));
}

/** Gives a conversation a name of the reader's own; an empty name goes back to its subject. */
export function useThreadName() {
  return useMailMutation(({ id, name }: { id: string; name: string }) => request<void>('PUT', `/api/emails/${id}/thread-name`, { name }));
}

/** Puts messages on the reader's pile to reply to later, or takes them off it. */
export function useReplyLater() {
  return useMailMutation(({ ids, later }: { ids: string[]; later: boolean }) => request<{ done: number }>('POST', '/api/emails/later', { ids, later }));
}

/** Asks to be told of new mail in a message's conversation, even while only chosen mail is announced. */
export function useFollow() {
  return useMailMutation(({ id, followed }: { id: string; followed: boolean }) => request<void>('POST', `/api/emails/${id}/follow`, { followed }));
}

/** The reader's VIPs, by address. */
export function useVips() {
  return useQuery({ queryKey: ['vips'], queryFn: async () => (await request<{ vips: string[] }>('GET', '/api/vips')).vips, staleTime: 60_000 });
}

export function useVipMutations() {
  const client = useQueryClient();
  const keep = ({ vips }: { vips: string[] }) => {
    client.setQueryData(['vips'], vips);
    void client.invalidateQueries({ queryKey: ['emails'] });
  };
  return {
    add: useMutation({ mutationFn: (value: string) => request<{ vips: string[] }>('PUT', '/api/vips', { value }), onSuccess: keep }),
    remove: useMutation({ mutationFn: (value: string) => request<{ vips: string[] }>('DELETE', '/api/vips', { value }), onSuccess: keep }),
  };
}

/**
 * Merges the conversations of some messages into the first one's, or separates a merged one again; splits a message
 * (with the replies to it) out of its conversation, or puts one split off back.
 */
export function useMerge() {
  return {
    merge: useMailMutation((ids: string[]) => request<{ threadId: string }>('POST', '/api/emails/merge', { ids })),
    separate: useMailMutation((id: string) => request<void>('DELETE', `/api/emails/${id}/merge`)),
    split: useMailMutation((id: string) => request<{ threadId: string }>('POST', `/api/emails/${id}/split`)),
    putBack: useMailMutation((id: string) => request<void>('DELETE', `/api/emails/${id}/split`)),
  };
}

/** Messages with attachments, newest first, narrowed to files with some text in their names or of one kind. */
export function useAttachmentLibrary(accountId: string | undefined, file: string, kind: AttachmentKind | undefined) {
  return useInfiniteQuery({
    queryKey: ['emails', 'attachments', accountId ?? 'all', file, kind ?? ''],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ view: 'attachments', limit: '100' });
      if (accountId) params.set('accountId', accountId);
      if (file) params.set('file', file);
      if (kind) params.set('kind', kind);
      if (pageParam) params.set('before', pageParam);
      return request<EmailListResponse>('GET', `/api/emails?${params}`);
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextBefore,
    placeholderData: (previous) => previous,
  });
}

/** Brings in the next older messages of a view's folders from the mail servers. */
export function useLoadOlder() {
  return useMailMutation((scope: { view: EmailView; accountId?: string; mailboxId?: string }) => request<LoadOlderResponse>('POST', '/api/emails/older', scope));
}

/** Has the mail servers themselves search, through whole messages and mail not yet loaded. What they find is kept. */
export function useServerSearch() {
  return useMailMutation((body: { q: string; accountId?: string }) => request<ServerSearchResponse>('POST', '/api/emails/search-server', { ...body, tz: zoneInUse() }));
}

/** One action on many messages: move them or change their flags. */
export function useBulk() {
  return useOfflineMailMutation(
    () => '/api/emails/bulk',
    (body: BulkRequest) => body,
    (body): LocalChange => (body.move ? { ids: body.ids, gone: true } : body.tags ? { ids: body.ids, tags: body.tags } : { ids: body.ids, flags: body.flags ?? {} }),
    { done: 0, skipped: 0 } as BulkResponse,
  );
}

/** The reader's tags; with `found`, also the keywords on their mail that are not yet among them. */
export function useTags(found = false) {
  return useQuery({
    queryKey: ['tags', found],
    queryFn: () => request<TagsResponse>('GET', `/api/tags${found ? '?found=1' : ''}`),
    staleTime: 60_000,
  });
}

/** Making, renaming, colouring and deleting tags. */
export function useTagMutations() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['tags'] });
  return {
    create: useMutation({
      mutationFn: (body: { name: string; color?: string; keyword?: string }) => request<{ tag: Tag }>('POST', '/api/tags', body),
      onSuccess: refresh,
    }),
    update: useMutation({
      mutationFn: ({ id, ...body }: { id: string; name?: string; color?: string }) => request<{ tag: Tag }>('PATCH', `/api/tags/${id}`, body),
      onSuccess: refresh,
    }),
    /** Deletes a tag, and takes it off the mail it is on. */
    remove: useMutation({
      mutationFn: (id: string) => request<void>('DELETE', `/api/tags/${id}`),
      onSuccess: () => Promise.all([refresh(), client.invalidateQueries({ queryKey: ['emails'] }), client.invalidateQueries({ queryKey: ['email'] }), client.invalidateQueries({ queryKey: ['rules'] })]),
    }),
  };
}

/** Every folder of every account. */
export function useMailboxes() {
  return useQuery({
    queryKey: ['mailboxes'],
    queryFn: async () => (await request<{ mailboxes: Mailbox[] }>('GET', '/api/mailboxes')).mailboxes,
    refetchInterval: 60_000,
  });
}

/** Creating, renaming and deleting folders on the mail server. */
export function useFolderMutations() {
  const client = useQueryClient();
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: ['mailboxes'] }), client.invalidateQueries({ queryKey: ['emails'] })]);
  return {
    create: useMutation({
      mutationFn: (body: CreateFolderRequest) => request<{ mailbox: Mailbox }>('POST', '/api/mailboxes', body),
      onSuccess: refresh,
    }),
    rename: useMutation({
      mutationFn: ({ id, name }: { id: string; name: string }) => request<{ mailbox: Mailbox }>('PATCH', `/api/mailboxes/${id}`, { name }),
      onSuccess: refresh,
    }),
    /** Sets a folder's colour; null removes it. */
    recolor: useMutation({
      mutationFn: ({ id, color }: { id: string; color: string | null }) => request<{ mailbox: Mailbox }>('PATCH', `/api/mailboxes/${id}`, { color }),
      onSuccess: () => client.invalidateQueries({ queryKey: ['mailboxes'] }),
    }),
    remove: useMutation({
      mutationFn: (id: string) => request<void>('DELETE', `/api/mailboxes/${id}`),
      onSuccess: refresh,
    }),
  };
}

export function useRules() {
  return useQuery({
    queryKey: ['rules'],
    queryFn: async () => (await request<{ rules: Rule[] }>('GET', '/api/rules')).rules,
  });
}

/** Creating, changing, ordering and running the rules that sort incoming mail. */
export function useRuleMutations() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['rules'] });
  return {
    create: useMutation({
      mutationFn: (body: RuleInput) => request<{ rule: Rule }>('POST', '/api/rules', body),
      onSuccess: refresh,
    }),
    update: useMutation({
      mutationFn: ({ id, ...body }: Partial<RuleInput> & { id: string }) => request<{ rule: Rule }>('PATCH', `/api/rules/${id}`, body),
      onSuccess: refresh,
    }),
    remove: useMutation({
      mutationFn: (id: string) => request<void>('DELETE', `/api/rules/${id}`),
      onSuccess: refresh,
    }),
    reorder: useMutation({
      mutationFn: (ids: string[]) => request<{ rules: Rule[] }>('POST', '/api/rules/reorder', { ids }),
      onSuccess: refresh,
    }),
    /** Tries conditions on recent inbox mail without acting on it; with `emailId`, also on that one message. */
    test: useMutation({
      mutationFn: (body: Pick<RuleInput, 'match' | 'conditions'> & { exceptions?: RuleCondition[]; accountId?: string; emailId?: string; further?: boolean }) => request<RuleTestResult>('POST', '/api/rules/test', body),
    }),
    /** Adds rules read from an exported file. */
    importRules: useMutation({
      mutationFn: (rules: unknown[]) => request<{ added: number; skipped: { name: string; reason: string }[] }>('POST', '/api/rules/import', { rules }),
      onSuccess: refresh,
    }),
    /** Applies a rule to the mail already in the inbox, then refreshes the lists it changed. */
    run: useMutation({
      mutationFn: (id: string) => request<RuleRunResponse>('POST', `/api/rules/${id}/run`, {}),
      onSuccess: () =>
        Promise.all([
          client.invalidateQueries({ queryKey: ['emails'] }),
          client.invalidateQueries({ queryKey: ['mailboxes'] }),
          client.invalidateQueries({ queryKey: ['accounts'] }),
        ]),
    }),
  };
}

/** Each account's "I am away" reply. */
export function useAutoReplies() {
  return useQuery({
    queryKey: ['auto-replies'],
    queryFn: () => request<AutoRepliesResponse>('GET', '/api/auto-replies'),
  });
}

export function useSaveAutoReply() {
  const client = useQueryClient();
  return useMutation({
    /** `target` is an account id, or `all` for the reply shared by every account (which also takes `applyToAll`). */
    mutationFn: ({ target, ...body }: AutoReplyInput & { target: string; applyToAll?: boolean }) =>
      request<AutoRepliesResponse>('PUT', `/api/auto-replies/${target}`, body),
    onSuccess: (data) => client.setQueryData(['auto-replies'], data),
  });
}

/**
 * Sends to the server, signing here when it asks: mail from an address whose S/MIME key is kept in this browser is
 * signed here (lib/smime).
 */
export async function signedHere<T>(send: (signed?: SmimeSigned) => Promise<T>): Promise<T> {
  try {
    return await send();
  } catch (err) {
    if (!(err instanceof ApiRequestError) || err.code !== 'smime_sign_here') throw err;
    const { withSigning } = await import('./smime');
    return withSigning(send, err);
  }
}

export function useSend() {
  return useMailMutation((body: SendRequest) => signedHere((signed) => request<{ status: 'sent' }>('POST', '/api/send', { ...body, ...(signed ? { smimeSigned: signed } : {}) })));
}

/** Deletes everything in a Trash or Spam folder for good. */
export function useEmptyFolder() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (mailboxId: string) => request<{ removed: number }>('POST', `/api/mailboxes/${mailboxId}/empty`, {}),
    onSettled: () => client.invalidateQueries(),
  });
}

/** Searches the user kept, to run again from the sidebar. */
export function useSavedSearches(enabled = true) {
  return useQuery({ queryKey: ['saved-searches'], queryFn: async () => (await request<{ searches: SavedSearch[] }>('GET', '/api/saved-searches')).searches, enabled });
}

export function useSavedSearchMutations() {
  const client = useQueryClient();
  const keep = ({ searches }: { searches: SavedSearch[] }) => client.setQueryData(['saved-searches'], searches);
  return {
    save: useMutation({ mutationFn: (body: { name: string; query: string }) => request<{ searches: SavedSearch[] }>('POST', '/api/saved-searches', body), onSuccess: keep }),
    remove: useMutation({ mutationFn: (id: string) => request<{ searches: SavedSearch[] }>('DELETE', `/api/saved-searches/${id}`), onSuccess: keep }),
  };
}

/** Sent messages with no answer in the time their writer chose. */
export function useFollowUps(enabled: boolean) {
  return useQuery({ queryKey: ['follow-ups'], queryFn: async () => (await request<{ followUps: FollowUp[] }>('GET', '/api/follow-ups')).followUps, enabled, refetchInterval: 5 * 60_000 });
}

export function useDismissFollowUp() {
  const client = useQueryClient();
  return useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/follow-ups/${id}`), onSettled: () => client.invalidateQueries({ queryKey: ['follow-ups'] }) });
}

/** Listens for the server's "something changed" events and refetches lists and badges at once. */
/** Where the team stands with an open message's conversation, in a mailbox of the organisation's. */
export function useTeamInfo(emailId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['team', 'conversation', emailId],
    enabled: enabled && Boolean(emailId),
    queryFn: () => request<TeamInfo>('GET', `/api/emails/${emailId}/team`),
    retry: false,
  });
}

/** Who else has an open message's team conversation open, who is replying to it, and the replies they are writing. */
export function usePresence(emailId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['presence', emailId],
    enabled: enabled && Boolean(emailId),
    queryFn: async () => {
      const { people, drafts } = await request<PresenceResponse>('GET', `/api/emails/${emailId}/presence`);
      return { people, drafts: drafts ?? [] };
    },
    retry: false,
  });
}

/** This tab, as the server tells its views apart. */
const TAB = Math.random().toString(36).slice(2, 12);

/**
 * Says, every 15 seconds, that this tab has a team conversation open (while the tab is in front and focused), or is
 * writing a reply to it (as long as the reply is open, wherever the tab is), and that it left when it does.
 */
export function useReportPresence(emailId: string | undefined, enabled: boolean, doing: 'viewing' | 'replying') {
  useEffect(() => {
    if (!enabled || !emailId) return;
    const view = `${TAB}:${doing}`;
    const say = (state: 'viewing' | 'replying' | 'gone') =>
      void request('POST', `/api/emails/${emailId}/presence`, { view, state }, { keepalive: state === 'gone' }).catch(() => {});
    const here = () => doing === 'replying' || (document.visibilityState === 'visible' && document.hasFocus());
    let shown = false;
    const tick = () => {
      const now = here();
      if (now) say(doing);
      else if (shown) say('gone');
      shown = now;
    };
    tick();
    const timer = setInterval(tick, 15_000);
    const leave = () => {
      shown = false;
      say('gone');
    };
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', tick);
    window.addEventListener('blur', tick);
    window.addEventListener('pagehide', leave);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', tick);
      window.removeEventListener('blur', tick);
      window.removeEventListener('pagehide', leave);
      leave();
    };
  }, [emailId, enabled, doing]);
}

export function useLiveUpdates(onEvent?: (event: ServerEvent) => void): void {
  const client = useQueryClient();
  // Kept in a ref so a new handler on each render does not reopen the stream.
  const handler = useRef(onEvent);
  handler.current = onEvent;
  useEffect(() => {
    const stream = new EventSource(withAs('/api/events'));
    stream.onmessage = (message) => {
      // Calendars and contacts that changed elsewhere refresh only themselves.
      const kind = (() => {
        try {
          return (JSON.parse(String(message.data)) as ServerEvent).type;
        } catch {
          return undefined;
        }
      })();
      if (kind === 'calendar') {
        void client.invalidateQueries({ queryKey: ['events'] });
        void client.invalidateQueries({ queryKey: ['calendars'] });
        void client.invalidateQueries({ queryKey: ['calendar-sources'] });
        return;
      }
      // Who else has a team conversation open: only that, and often, so nothing else is fetched again.
      if (kind === 'presence') {
        void client.invalidateQueries({ queryKey: ['presence'] });
        return;
      }
      if (kind === 'contacts') {
        void client.invalidateQueries({ queryKey: ['contacts'] });
        void client.invalidateQueries({ queryKey: ['contact-sources'] });
        void client.invalidateQueries({ queryKey: ['recipients'] });
        return;
      }
      void client.invalidateQueries({ queryKey: ['emails'] });
      void client.invalidateQueries({ queryKey: ['team'] });
      void client.invalidateQueries({ queryKey: ['accounts'] });
      void client.invalidateQueries({ queryKey: ['drafts'] });
      void client.invalidateQueries({ queryKey: ['mailboxes'] });
      // A new answer can settle a reminder, and a reminder can fall due.
      void client.invalidateQueries({ queryKey: ['follow-ups'] });
      try {
        handler.current?.(JSON.parse(String(message.data)) as ServerEvent);
      } catch {
        // An event that cannot be read still served its purpose: the lists were refreshed.
      }
    };
    // EventSource reconnects by itself; the timed refetch covers any gap.
    return () => stream.close();
  }, [client]);
}

/** Unsent messages saved on the server, newest first. */
export function useDrafts() {
  return useQuery({
    queryKey: ['drafts'],
    queryFn: async () => (await request<{ drafts: Draft[] }>('GET', '/api/drafts')).drafts,
  });
}

/** The blocked and safe senders. */
export function useSenders() {
  return useQuery({
    queryKey: ['senders'],
    queryFn: async () => (await request<{ senders: SenderEntry[] }>('GET', '/api/senders')).senders,
    staleTime: 60_000,
  });
}

/** Adding a sender to a list (which takes it off the other) and removing one. */
export function useSenderMutations() {
  const client = useQueryClient();
  const store = ({ senders }: { senders: SenderEntry[] }) => client.setQueryData(['senders'], senders);
  return {
    put: useMutation({ mutationFn: (entry: SenderEntry) => request<{ senders: SenderEntry[] }>('PUT', '/api/senders', entry), onSuccess: store }),
    remove: useMutation({ mutationFn: (value: string) => request<{ senders: SenderEntry[] }>('DELETE', '/api/senders', { value }), onSuccess: store }),
  };
}

/**
 * Whether the person shown may see an area, so a list their role does not allow is not asked for (the server would
 * refuse it: a role with mail alone, opening mail, asked for contacts, events and templates). False until known.
 */
function useMaySee(area: PermissionArea): boolean {
  const me = useMe().data;
  return Boolean(me && allows(me.permissions, area, 'view'));
}

export function useTemplates() {
  return useQuery({
    enabled: useMaySee('templates'),
    queryKey: ['templates'],
    queryFn: async () => (await request<{ templates: Template[] }>('GET', '/api/templates')).templates,
    staleTime: 60_000,
  });
}

export function useTemplateMutations() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['templates'] });
  return {
    create: useMutation({ mutationFn: (input: TemplateInput) => request<{ template: Template }>('POST', '/api/templates', input), onSuccess: refresh }),
    update: useMutation({
      mutationFn: ({ id, ...input }: TemplateInput & { id: string }) => request<{ template: Template }>('PUT', `/api/templates/${id}`, input),
      onSuccess: refresh,
    }),
    remove: useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/templates/${id}`), onSuccess: refresh }),
  };
}

const contactsQuery = {
  queryKey: ['contacts'],
  queryFn: () => request<{ contacts: Contact[]; books: AddressBook[]; defaultPlace: ContactPlace }>('GET', '/api/contacts'),
  staleTime: 60_000,
} as const;

/** Every contact the user can see: their own, and those in shared address books given to them. */
export function useContacts() {
  return useQuery({ ...contactsQuery, enabled: useMaySee('contacts'), select: (data) => data.contacts });
}

/** The user's contact groups. */
export function useContactGroups() {
  return useQuery({ queryKey: ['contact-groups'], queryFn: async () => (await request<{ groups: ContactGroup[] }>('GET', '/api/contact-groups')).groups });
}

export function useContactGroupMutations() {
  const client = useQueryClient();
  const keep = ({ groups }: { groups: ContactGroup[] }) => client.setQueryData(['contact-groups'], groups);
  return {
    create: useMutation({ mutationFn: (body: { name: string; contactIds?: string[] }) => request<{ groups: ContactGroup[] }>('POST', '/api/contact-groups', body), onSuccess: keep }),
    update: useMutation({
      mutationFn: ({ id, ...body }: { id: string; name?: string; contactIds?: string[] }) => request<{ groups: ContactGroup[] }>('PUT', `/api/contact-groups/${id}`, body),
      onSuccess: keep,
    }),
    remove: useMutation({ mutationFn: (id: string) => request<{ groups: ContactGroup[] }>('DELETE', `/api/contact-groups/${id}`), onSuccess: keep }),
  };
}

/** Address books elsewhere kept in step with the user's own contacts, and whether Google's can be connected here. */
export function useContactSources(enabled = true) {
  return useQuery({
    queryKey: ['contact-sources'],
    queryFn: () =>
      request<{ sources: ContactSource[]; google: boolean; microsoft: boolean; awaitingPermission: { accountId: string; address: string }[] }>('GET', '/api/contact-sources'),
    enabled,
    staleTime: 30_000,
  });
}

export function useContactSourceMutations() {
  const client = useQueryClient();
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: ['contact-sources'] }), client.invalidateQueries({ queryKey: ['contacts'] }), client.invalidateQueries({ queryKey: ['recipients'] })]);
  return {
    add: useMutation({
      mutationFn: (body: { provider: ContactProvider; name?: string; serverUrl?: string; username: string; password: string }) => request<{ source: ContactSource }>('POST', '/api/contact-sources', body),
      onSuccess: refresh,
    }),
    update: useMutation({ mutationFn: ({ id, ...body }: { id: string; name?: string; password?: string }) => request<{ source: ContactSource }>('PATCH', `/api/contact-sources/${id}`, body), onSuccess: refresh }),
    sync: useMutation({ mutationFn: (id: string) => request<{ source: ContactSource }>('POST', `/api/contact-sources/${id}/sync`, {}), onSettled: refresh }),
    remove: useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/contact-sources/${id}`), onSuccess: refresh }),
    /** Where to sign in with Google; the browser goes there and comes back to the contacts page. */
    google: useMutation({ mutationFn: () => request<{ url: string }>('POST', '/api/contact-sources/google/start', {}) }),
    refresh,
  };
}

export const microsoftContactsApi = {
  start: () => request<MicrosoftStartResponse>('POST', '/api/contact-sources/microsoft/start', {}),
  poll: (flowId: string) => request<{ status: 'pending' | 'connected' | 'failed'; message?: string }>('POST', '/api/contact-sources/microsoft/poll', { flowId }).then(pollShown),
};

/** The shared address books the user has been given. */
export function useAddressBooks() {
  return useQuery({ ...contactsQuery, enabled: useMaySee('contacts'), select: (data) => data.books });
}

/** Where a new contact goes: an address book kept in step elsewhere, a shared book, or (neither) Dakiya only. */
export interface ContactPlace {
  sourceId?: string;
  bookId?: string;
}

/** Where the user's new contacts go when no address book is named, and choosing it. */
export function useContactDefault() {
  const client = useQueryClient();
  return {
    query: useQuery({ ...contactsQuery, enabled: useMaySee('contacts'), select: (data) => data.defaultPlace }),
    choose: useMutation({
      mutationFn: (place: ContactPlace) => request<{ defaultPlace: ContactPlace }>('PUT', '/api/contacts/default', place),
      onSuccess: () => client.invalidateQueries({ queryKey: ['contacts'] }),
    }),
  };
}

/** The shared address books and who has each, for an administrator. */
export function useOrgAddressBooks(enabled = true) {
  return useQuery({ queryKey: ['admin', 'address-books'], queryFn: async () => (await request<{ books: OrgAddressBook[] }>('GET', '/api/admin/address-books')).books, enabled });
}

export function useContactMutations() {
  const client = useQueryClient();
  // Suggestions while writing come partly from the address book, so they are refreshed too.
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: ['contacts'] }), client.invalidateQueries({ queryKey: ['recipients'] })]);
  return {
    create: useMutation({ mutationFn: (input: ContactInput) => request<{ contact: Contact }>('POST', '/api/contacts', input), onSuccess: refresh }),
    update: useMutation({
      mutationFn: ({ id, ...input }: ContactInput & { id: string }) => request<{ contact: Contact }>('PUT', `/api/contacts/${id}`, input),
      onSuccess: refresh,
    }),
    remove: useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/contacts/${id}`), onSuccess: refresh }),
    importFile: useMutation({
      mutationFn: (body: { vcard: string; bookId?: string }) => request<{ added: number; skipped: number }>('POST', '/api/contacts/import', body),
      onSuccess: refresh,
    }),
  };
}

/** The calendar's events that overlap a span of time. */
export function useEvents(from: Date, to: Date, refetchEvery?: number) {
  return useQuery({
    enabled: useMaySee('calendar'),
    queryKey: ['events', from.toISOString(), to.toISOString()],
    queryFn: async () =>
      (await request<{ events: CalendarEvent[] }>('GET', `/api/calendar/events?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`)).events,
    placeholderData: (previous) => previous,
    ...(refetchEvery ? { refetchInterval: refetchEvery } : {}),
  });
}

/** The calendar event an invitation was added as, if it has been. */
export function useInvitedEvent(uid: string | undefined) {
  return useQuery({
    queryKey: ['events', 'uid', uid],
    queryFn: async () => (await request<{ event: CalendarEvent | null }>('GET', `/api/calendar/by-uid?uid=${encodeURIComponent(uid ?? '')}`)).event,
    enabled: uid !== undefined,
  });
}

export function useEventMutations() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['events'] });
  return {
    // `problem` says when the event was saved but its guests could not be told.
    create: useMutation({ mutationFn: (input: CalendarEventInput) => request<{ event: CalendarEvent; problem?: string }>('POST', '/api/calendar/events', input), onSuccess: refresh }),
    update: useMutation({
      mutationFn: ({ id, ...input }: CalendarEventInput & { id: string }) => request<{ event: CalendarEvent; problem?: string }>('PUT', `/api/calendar/events/${id}`, input),
      onSuccess: refresh,
    }),
    remove: useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/calendar/events/${id}`), onSuccess: refresh }),
    /** Answers an invitation in the calendar; the organiser is told. */
    answer: useMutation({
      mutationFn: ({ id, response }: { id: string; response: 'accepted' | 'declined' | 'tentative' }) =>
        request<{ response: 'accepted' | 'declined' | 'tentative' }>('POST', `/api/calendar/events/${id}/respond`, { response }),
      onSuccess: refresh,
    }),
    /** Changes one date of a repeating event by itself. */
    occurrence: useMutation({
      mutationFn: ({ id, ...change }: { id: string; original: string; start: string; end: string; title?: string; location?: string; notes?: string }) =>
        request<{ event: CalendarEvent }>('PUT', `/api/calendar/events/${id}/occurrence`, change),
      onSuccess: refresh,
    }),
    /** Removes one date of a repeating event. */
    skip: useMutation({
      mutationFn: ({ id, start }: { id: string; start: string }) => request<{ event: CalendarEvent }>('POST', `/api/calendar/events/${id}/skip`, { start }),
      onSuccess: refresh,
    }),
  };
}

/** When people on this server are busy in a span of time: times only. Addresses of no one here come back as unknown. */
export function useBusy(emails: string[], from: Date | undefined, to: Date | undefined) {
  return useQuery({
    queryKey: ['busy', emails.join(','), from?.toISOString(), to?.toISOString()],
    queryFn: () =>
      request<{ busy: Record<string, { start: string; end: string }[]>; unknown: string[] }>(
        'GET',
        `/api/calendar/busy?from=${encodeURIComponent(from!.toISOString())}&to=${encodeURIComponent(to!.toISOString())}&emails=${encodeURIComponent(emails.join(','))}`,
      ),
    enabled: emails.length > 0 && from !== undefined && to !== undefined,
    staleTime: 60_000,
  });
}

/** Answers the invitation in a message: tells the organiser and keeps the calendar in step. */
export function useAnswerInvitation() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ emailId, response }: { emailId: string; response: 'accepted' | 'declined' | 'tentative' }) => request<{ response: string }>('POST', `/api/emails/${emailId}/invitation`, { response }),
    onSuccess: () => Promise.all([client.invalidateQueries({ queryKey: ['events'] }), client.invalidateQueries({ queryKey: ['email'] })]),
  });
}

export function useCalendars() {
  return useQuery({
    queryKey: ['calendars'],
    queryFn: async () => (await request<{ calendars: Calendar[] }>('GET', '/api/calendar/calendars')).calendars,
    staleTime: 60_000,
  });
}

export function useCalendarMutations() {
  const client = useQueryClient();
  // Deleting a calendar removes its events, and importing adds some, so both lists are refreshed.
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: ['calendars'] }), client.invalidateQueries({ queryKey: ['events'] })]);
  type Input = Pick<Calendar, 'name' | 'color'> & { refreshMinutes?: number };
  return {
    create: useMutation({ mutationFn: (input: Input) => request<{ calendar: Calendar }>('POST', '/api/calendar/calendars', input), onSuccess: refresh }),
    /** Keeps a copy of a calendar published elsewhere, from its link. */
    subscribe: useMutation({ mutationFn: (input: Input & { url: string }) => request<{ calendar: Calendar }>('POST', '/api/calendar/subscriptions', input), onSuccess: refresh }),
    /** Fetches a calendar's link now. */
    refreshLink: useMutation({ mutationFn: (id: string) => request<{ calendar: Calendar }>('POST', `/api/calendar/calendars/${id}/refresh`, {}), onSettled: refresh }),
    update: useMutation({ mutationFn: ({ id, ...input }: Input & { id: string }) => request<{ calendar: Calendar }>('PUT', `/api/calendar/calendars/${id}`, input), onSuccess: refresh }),
    /** Chooses the calendar new events go in. */
    makeDefault: useMutation({ mutationFn: (calendarId: string) => request('PUT', '/api/calendar/default', { calendarId }), onSuccess: refresh }),
    remove: useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/calendar/calendars/${id}`), onSuccess: refresh }),
    importFile: useMutation({
      mutationFn: (body: { ics: string; calendarId: string }) => request<CalendarImportResult>('POST', '/api/calendar/import', body),
      onSuccess: refresh,
    }),
  };
}

/** Calendar accounts elsewhere kept in step both ways, and whether Google's and Microsoft's can be connected here. */
export function useCalendarSources(enabled = true) {
  return useQuery({
    queryKey: ['calendar-sources'],
    queryFn: () =>
      request<{ sources: CalendarSource[]; google: boolean; microsoft: boolean; awaitingPermission: { accountId: string; address: string }[] }>('GET', '/api/calendar-sources'),
    enabled,
    staleTime: 30_000,
  });
}

export function useCalendarSourceMutations() {
  const client = useQueryClient();
  const refresh = () =>
    Promise.all([client.invalidateQueries({ queryKey: ['calendar-sources'] }), client.invalidateQueries({ queryKey: ['calendars'] }), client.invalidateQueries({ queryKey: ['events'] })]);
  return {
    add: useMutation({
      mutationFn: (body: { provider: CalendarProvider; name?: string; serverUrl?: string; username: string; password: string }) => request<{ source: CalendarSource }>('POST', '/api/calendar-sources', body),
      onSuccess: refresh,
    }),
    update: useMutation({ mutationFn: ({ id, ...body }: { id: string; name?: string; password?: string }) => request<{ source: CalendarSource }>('PATCH', `/api/calendar-sources/${id}`, body), onSuccess: refresh }),
    sync: useMutation({ mutationFn: (id: string) => request<{ source: CalendarSource }>('POST', `/api/calendar-sources/${id}/sync`, {}), onSettled: refresh }),
    remove: useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/calendar-sources/${id}`), onSuccess: refresh }),
    /** Where to sign in with Google; the browser goes there and comes back to the calendar. */
    google: useMutation({ mutationFn: () => request<{ url: string }>('POST', '/api/calendar-sources/google/start', {}) }),
    refresh,
  };
}

export const microsoftCalendarApi = {
  start: () => request<MicrosoftStartResponse>('POST', '/api/calendar-sources/microsoft/start', {}),
  poll: (flowId: string) => request<{ status: 'pending' | 'connected' | 'failed'; message?: string }>('POST', '/api/calendar-sources/microsoft/poll', { flowId }).then(pollShown),
};

/** Past and present imports. Checked every few seconds while one is running, to show its progress. */
export function useImports() {
  return useQuery({
    queryKey: ['imports'],
    queryFn: async () => (await request<{ imports: MailImport[] }>('GET', '/api/imports')).imports,
    refetchInterval: (query) => (query.state.data?.some((i) => i.status === 'running') ? 3000 : false),
  });
}

export function useImportMutations() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['imports'] });
  return {
    start: useMutation({ mutationFn: (body: { fromAccountId: string; toAccountId: string }) => request<{ import: MailImport }>('POST', '/api/imports', body), onSuccess: refresh }),
    cancel: useMutation({ mutationFn: (id: string) => request<{ import: MailImport }>('POST', `/api/imports/${id}/cancel`, {}), onSuccess: refresh }),
  };
}

/**
 * Uploads a mail file (mbox, .eml or Outlook .pst) to be imported into an account, reporting how much has gone up.
 * Sent with XMLHttpRequest, as fetch cannot tell how an upload is getting on.
 */
export function uploadMailFile(accountId: string, file: File, onProgress: (fraction: number) => void): Promise<MailImport> {
  const params = new URLSearchParams({ accountId, name: file.name });
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/imports/file?${params}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    for (const [name, value] of Object.entries(asHeader())) xhr.setRequestHeader(name, value);
    xhr.setRequestHeader('accept', 'application/json');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onerror = () => reject(new ApiRequestError(0, 'unreachable', t('Cannot reach the Dakiya server.')));
    xhr.onload = () => {
      let data: ({ import: MailImport } & Partial<ApiError>) | null = null;
      try {
        data = JSON.parse(xhr.responseText) as { import: MailImport } & Partial<ApiError>;
      } catch {
        // Not JSON: a proxy in front of Dakiya answered, such as one refusing a large file.
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.import) resolve(data.import);
      else if (xhr.status === 413 && !data?.message) reject(new ApiRequestError(413, 'too_large', t('That file is larger than the server accepts.')));
      else reject(new ApiRequestError(xhr.status, data?.error ?? 'error', data?.message ?? t('Could not upload {name}.', { name: file.name })));
    };
    xhr.send(file);
  });
}

/** Files sent as links and protected messages that are still live, and whether this server offers them. */
export function useLinks(enabled = true) {
  return useQuery({
    queryKey: ['links'],
    queryFn: () => request<{ settings: LinkSettings; files: SharedFile[]; messages: ProtectedMessage[] }>('GET', '/api/links'),
    enabled,
    staleTime: 60_000,
  });
}

export function useLinkMutations() {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['links'] });
  return {
    removeFile: useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/links/files/${id}`), onSuccess: refresh }),
    removeMessage: useMutation({ mutationFn: (id: string) => request<void>('DELETE', `/api/links/messages/${id}`), onSuccess: refresh }),
  };
}

/** Uploads a file to be sent as a link that lasts `days`, reporting how much has gone up. */
export function uploadLinkFile(file: File, days: number, onProgress: (fraction: number) => void): Promise<SharedFile> {
  const params = new URLSearchParams({ name: file.name, type: file.type || 'application/octet-stream', days: String(days) });
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/links/files?${params}`);
    xhr.withCredentials = true;
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    for (const [name, value] of Object.entries(asHeader())) xhr.setRequestHeader(name, value);
    xhr.setRequestHeader('accept', 'application/json');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress(event.loaded / event.total);
    };
    xhr.onerror = () => reject(new ApiRequestError(0, 'unreachable', t('Cannot reach the Dakiya server.')));
    xhr.onload = () => {
      let data: ({ file: SharedFile } & Partial<ApiError>) | null = null;
      try {
        data = JSON.parse(xhr.responseText) as { file: SharedFile } & Partial<ApiError>;
      } catch {
        // Not JSON: a proxy in front of Dakiya answered, such as one refusing a large file.
      }
      if (xhr.status >= 200 && xhr.status < 300 && data?.file) resolve(data.file);
      else if (xhr.status === 413 && !data?.message) reject(new ApiRequestError(413, 'too_large', t('That file is larger than the server accepts.')));
      else reject(new ApiRequestError(xhr.status, data?.error ?? 'error', data?.message ?? t('Could not upload {name}.', { name: file.name })));
    };
    xhr.send(file);
  });
}

/** Answers a message's request for a read receipt: sends one, or declines. */
export function useAnswerReceipt() {
  return useMailMutation(({ id, send }: { id: string; send: boolean }) => request<void>('POST', `/api/emails/${id}/receipt`, { send }));
}

/** Setting up, confirming and turning off two-step sign-in for the signed-in user. */
export function useTwoStep() {
  const client = useQueryClient();
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: ['me'] }), client.invalidateQueries({ queryKey: ['security-activity'] })]);
  return {
    start: useMutation({ mutationFn: () => request<{ secret: string; uri: string }>('POST', '/api/auth/two-step/start', {}) }),
    confirm: useMutation({ mutationFn: (code: string) => request<{ recoveryCodes: string[] }>('POST', '/api/auth/two-step/confirm', { code }), onSuccess: refresh }),
    disable: useMutation({ mutationFn: (password: string) => request<void>('POST', '/api/auth/two-step/disable', { password }), onSuccess: refresh }),
  };
}

/** Things the signed-in user sets about themselves: where they are, and whether reminders also come by email. */
export function useUpdateMe() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { timeZone?: string; emailReminders?: boolean; notifyMode?: NotifySettings['mode']; quietHours?: QuietHours | null; mutedAccounts?: string[]; mainAccountId?: string | null; brandLogos?: boolean; pictureOrder?: 'contact' | 'logo'; pictureSources?: { id: SenderPictureSource; on: boolean }[]; language?: 'en' | 'fr' | 'hi' | 'pa'; replyName?: string | null }) =>
      request<{ user: User }>('PUT', '/api/auth/me', body),
    onSuccess: ({ user }) => client.setQueryData(['me'], user),
  });
}

/** Sets the person's own picture, as a `data:` address, or with null takes it away. */
export function useMyPhoto() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (photo: string | null) => request<{ user: User }>('PUT', '/api/auth/photo', { photo }),
    onSuccess: ({ user }) => {
      client.setQueryData(['me'], user);
      void client.invalidateQueries({ queryKey: ['sign-ins'] });
    },
  });
}

/**
 * The browsers someone is signed in on, and what has happened to their sign-in lately: the signed-in
 * user's own, or with `userId`, a user's as an administrator sees them.
 */
export function useSecurityActivity(userId?: string) {
  return useQuery({
    queryKey: ['security-activity', userId ?? 'me'],
    queryFn: () => request<SecurityActivity>('GET', userId ? `/api/admin/users/${userId}/activity` : '/api/auth/activity'),
  });
}

/** Signs out one browser, or all of them but the asker's own: of the signed-in user, or with `userId`, of that user. */
export function useEndSessions(userId?: string) {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: ['security-activity', userId ?? 'me'] });
  return {
    one: useMutation({
      mutationFn: (id: string) => request<void>('DELETE', userId ? `/api/admin/users/${userId}/sessions/${encodeURIComponent(id)}` : `/api/auth/sessions/${encodeURIComponent(id)}`),
      onSettled: refresh,
    }),
    others: useMutation({ mutationFn: () => request<void>('POST', userId ? `/api/admin/users/${userId}/sign-out` : '/api/auth/sessions/sign-out-others', {}), onSettled: refresh }),
  };
}

/** Whether this server can email a link to choose a new password: it needs its address set and a mailbox to send from. */
export function useResetAvailable() {
  return useQuery({ queryKey: ['reset-available'], queryFn: async () => (await request<{ available: boolean }>('GET', '/api/auth/forgot')).available, staleTime: 5 * 60_000 });
}

/** Asks for a link to choose a new password. The answer is the same whether or not the sign-in exists. */
export function useForgotPassword() {
  return useMutation({ mutationFn: (email: string) => request<{ status: string }>('POST', '/api/auth/forgot', { email }) });
}

/** Chooses a new password with the link from that email. */
export function useResetPassword() {
  return useMutation({ mutationFn: (body: { token: string; password: string }) => request<void>('POST', '/api/auth/reset', body) });
}

/** Changes the signed-in user's own password. */
export function useChangePassword() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { current: string; password: string }) => request<void>('POST', '/api/auth/password', body),
    // The password they were given no longer stands between them and Dakiya.
    onSuccess: () => Promise.all([client.invalidateQueries({ queryKey: ['me'] }), client.invalidateQueries({ queryKey: ['security-activity'] })]),
  });
}

export function useAdminUsers() {
  return useQuery({ queryKey: ['admin', 'users'], queryFn: async () => (await request<{ users: ManagedUser[] }>('GET', '/api/admin/users')).users });
}

export function useAdminRoles(enabled: boolean) {
  return useQuery({ queryKey: ['admin', 'roles'], queryFn: async () => (await request<{ roles: Role[] }>('GET', '/api/admin/roles')).roles, enabled });
}

export function useAdminSettings(enabled: boolean) {
  return useQuery({ queryKey: ['admin', 'settings'], queryFn: () => request<AdminSettings>('GET', '/api/admin/settings'), enabled });
}

export interface AdminSettings {
  allowSignup: boolean;
  /** The organisation mailbox Dakiya sends its own messages from, such as welcome messages. */
  systemMailboxId: string | null;
  /** The address Dakiya's own SMTP server sends as, when one is set (Administration, Outgoing mail). */
  systemSmtpFrom: string | null;
  /** Whether Dakiya can send its own messages at all: through its SMTP server or the chosen mailbox. */
  canSendMail: boolean;
  /** Whether people can sign in with the organisation's directory (Administration, Directory). */
  directoryOn: boolean;
  signInLimits: SignInLimits;
  /** Days the audit log keeps its entries; null for ever. */
  auditKeepDays: number | null;
  /** Who must use two-step sign-in. */
  requireTwoStep: 'none' | 'administrators' | 'everyone';
  /** Whether people see how full their mailboxes are. */
  showStorage: boolean;
}

export function useMicrosoftSettings() {
  return useQuery({ queryKey: ['admin', 'microsoft'], queryFn: () => request<MicrosoftSettings>('GET', '/api/admin/settings/microsoft') });
}

/** Asks Microsoft whether it knows a registration, without saving it. */
export function checkMicrosoft(body: { clientId: string; tenant: string }) {
  return request<{ ok: true } | { ok: false; message: string }>('POST', '/api/admin/settings/microsoft/check', body);
}

export function useGroups(enabled = true) {
  return useQuery({ queryKey: ['admin', 'groups'], queryFn: async () => (await request<{ groups: Group[] }>('GET', '/api/admin/groups')).groups, enabled });
}

export function useOrgCalendars(enabled = true) {
  return useQuery({ queryKey: ['admin', 'calendars'], queryFn: async () => (await request<{ calendars: OrgCalendar[] }>('GET', '/api/admin/calendars')).calendars, enabled });
}

export function useOrgMailboxes(enabled = true) {
  return useQuery({ queryKey: ['admin', 'mailboxes'], queryFn: async () => (await request<{ mailboxes: OrgMailbox[] }>('GET', '/api/admin/mailboxes')).mailboxes, enabled, refetchInterval: 30_000 });
}

/** What administrators have done, newest first, a page at a time. */
export function useAuditLog() {
  return useInfiniteQuery({
    queryKey: ['admin', 'audit'],
    queryFn: ({ pageParam }) => request<{ entries: AuditEntry[]; nextBefore?: string }>('GET', `/api/admin/audit${pageParam ? `?before=${pageParam}` : ''}`),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextBefore,
  });
}

/** Turns an administrator who still holds mail into two sign-ins. Returns the signed-in user as they are afterwards. */
export function useSplitAdmin() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: { email: string; password: string }) => request<{ user: User }>('POST', '/api/auth/split', body),
    onSuccess: ({ user }) => switchUser(client, user),
  });
}

export function useAdminMutations() {
  const client = useQueryClient();
  // A change to a role or a user can change what the signed-in user themselves may do.
  const refresh = () => Promise.all([client.invalidateQueries({ queryKey: ['admin'] }), client.invalidateQueries({ queryKey: ['me'] })]);
  return {
    createUser: useMutation({
      mutationFn: (body: { email: string; roleId: string; delivery: 'password' | 'email'; password?: string; contactEmail?: string }) => request('POST', '/api/admin/users', body),
      onSuccess: refresh,
    }),
    changeUser: useMutation({
      mutationFn: ({ id, ...body }: { id: string; roleId?: string; disabled?: boolean; password?: string; smimeOff?: boolean }) => request('PATCH', `/api/admin/users/${id}`, body),
      onSuccess: refresh,
    }),
    resetTwoStep: useMutation({ mutationFn: (id: string) => request('POST', `/api/admin/users/${id}/two-step/reset`, {}), onSuccess: refresh }),
    signOutUser: useMutation({ mutationFn: (id: string) => request<void>('POST', `/api/admin/users/${id}/sign-out`, {}), onSuccess: refresh }),
    deleteUser: useMutation({ mutationFn: (id: string) => request('DELETE', `/api/admin/users/${id}`), onSuccess: refresh }),
    createRole: useMutation({ mutationFn: (body: RoleInput) => request('POST', '/api/admin/roles', body), onSuccess: refresh }),
    updateRole: useMutation({ mutationFn: ({ id, ...body }: RoleInput & { id: string }) => request('PUT', `/api/admin/roles/${id}`, body), onSuccess: refresh }),
    makeDefault: useMutation({ mutationFn: (id: string) => request('POST', `/api/admin/roles/${id}/default`, {}), onSuccess: refresh }),
    deleteRole: useMutation({ mutationFn: (id: string) => request('DELETE', `/api/admin/roles/${id}`), onSuccess: refresh }),
    setShowStorage: useMutation({ mutationFn: (showStorage: boolean) => request('PUT', '/api/admin/settings', { showStorage }), onSuccess: refresh }),
    setSignup: useMutation({ mutationFn: (allowSignup: boolean) => request('PUT', '/api/admin/settings', { allowSignup }), onSuccess: refresh }),
    setRequireTwoStep: useMutation({ mutationFn: (requireTwoStep: AdminSettings['requireTwoStep']) => request('PUT', '/api/admin/settings', { requireTwoStep }), onSuccess: refresh }),
    setAuditKeep: useMutation({ mutationFn: (auditKeepDays: number | null) => request('PUT', '/api/admin/settings', { auditKeepDays }), onSuccess: refresh }),
    setSignInLimits: useMutation({ mutationFn: (signInLimits: SignInLimits) => request('PUT', '/api/admin/settings', { signInLimits }), onSuccess: refresh }),
    saveMicrosoft: useMutation({ mutationFn: (body: { clientId: string; tenant: string }) => request<MicrosoftSettings>('PUT', '/api/admin/settings/microsoft', body), onSuccess: refresh }),
    removeMicrosoft: useMutation({ mutationFn: () => request<MicrosoftSettings>('DELETE', '/api/admin/settings/microsoft'), onSuccess: refresh }),
    changeMailbox: useMutation({ mutationFn: ({ id, ...changes }: UpdateAccountRequest & { id: string }) => request<void>('PATCH', `/api/admin/mailboxes/${id}`, changes), onSuccess: refresh }),
    setSystemMailbox: useMutation({ mutationFn: (systemMailboxId: string | null) => request('PUT', '/api/admin/settings', { systemMailboxId }), onSuccess: refresh }),
    createGroup: useMutation({ mutationFn: (name: string) => request('POST', '/api/admin/groups', { name }), onSuccess: refresh }),
    renameGroup: useMutation({ mutationFn: ({ id, name }: { id: string; name: string }) => request('PUT', `/api/admin/groups/${id}`, { name }), onSuccess: refresh }),
    removeGroup: useMutation({ mutationFn: (id: string) => request('DELETE', `/api/admin/groups/${id}`), onSuccess: refresh }),
    addMember: useMutation({ mutationFn: ({ groupId, userId }: { groupId: string; userId: string }) => request('PUT', `/api/admin/groups/${groupId}/members/${userId}`, {}), onSuccess: refresh }),
    removeMember: useMutation({ mutationFn: ({ groupId, userId }: { groupId: string; userId: string }) => request('DELETE', `/api/admin/groups/${groupId}/members/${userId}`), onSuccess: refresh }),
    /** Gives a mailbox or a calendar to a group, changes the level, or with no level takes it away. */
    setGroupAccess: useMutation({
      mutationFn: ({ kind, id, groupId, level }: { kind: 'mailboxes' | 'calendars' | 'address-books'; id: string; groupId: string; level?: string }) =>
        level ? request('PUT', `/api/admin/${kind}/${id}/groups/${groupId}`, { level }) : request('DELETE', `/api/admin/${kind}/${id}/groups/${groupId}`),
      onSuccess: refresh,
    }),
    /** Adds a vCard file's contacts to a shared address book. */
    importBook: useMutation({
      mutationFn: ({ id, vcard }: { id: string; vcard: string }) => request<{ added: number; skipped: number }>('POST', `/api/admin/address-books/${id}/import`, { vcard }),
      onSuccess: refresh,
    }),
    createBook: useMutation({ mutationFn: (name: string) => request('POST', '/api/admin/address-books', { name }), onSuccess: refresh }),
    renameBook: useMutation({ mutationFn: ({ id, name }: { id: string; name: string }) => request('PUT', `/api/admin/address-books/${id}`, { name }), onSuccess: refresh }),
    removeBook: useMutation({ mutationFn: (id: string) => request('DELETE', `/api/admin/address-books/${id}`), onSuccess: refresh }),
    /** Gives an address book to one person, changes the level, or with no level takes it away. */
    setBookAccess: useMutation({
      mutationFn: ({ bookId, userId, level }: { bookId: string; userId: string; level?: 'view' | 'edit' }) =>
        level ? request('PUT', `/api/admin/address-books/${bookId}/access/${userId}`, { level }) : request('DELETE', `/api/admin/address-books/${bookId}/access/${userId}`),
      onSuccess: refresh,
    }),
    changeEmail: useMutation({ mutationFn: ({ id, email }: { id: string; email: string }) => request('PATCH', `/api/admin/users/${id}/email`, { email }), onSuccess: refresh }),
    createCalendar: useMutation({ mutationFn: (body: { name: string; color: string }) => request('POST', '/api/admin/calendars', body), onSuccess: refresh }),
    updateCalendar: useMutation({ mutationFn: ({ id, ...body }: { id: string; name: string; color: string }) => request('PUT', `/api/admin/calendars/${id}`, body), onSuccess: refresh }),
    removeCalendar: useMutation({ mutationFn: (id: string) => request('DELETE', `/api/admin/calendars/${id}`), onSuccess: refresh }),
    setCalendarAccess: useMutation({
      mutationFn: ({ calendarId, userId, level }: { calendarId: string; userId: string; level: 'view' | 'edit' }) => request('PUT', `/api/admin/calendars/${calendarId}/access/${userId}`, { level }),
      onSuccess: refresh,
    }),
    removeCalendarAccess: useMutation({
      mutationFn: ({ calendarId, userId }: { calendarId: string; userId: string }) => request('DELETE', `/api/admin/calendars/${calendarId}/access/${userId}`),
      onSuccess: refresh,
    }),
    removeMailbox: useMutation({ mutationFn: (id: string) => request('DELETE', `/api/admin/mailboxes/${id}`), onSuccess: refresh }),
    setAttribution: useMutation({
      mutationFn: ({ mailboxId, attribution, template }: { mailboxId: string; attribution: Attribution; template?: string }) =>
        request('PUT', `/api/admin/mailboxes/${mailboxId}/attribution`, { attribution, ...(template !== undefined ? { template } : {}) }),
      onSuccess: refresh,
    }),
    setAccess: useMutation({
      mutationFn: ({ mailboxId, userId, level }: { mailboxId: string; userId: string; level: AccessLevel }) => request('PUT', `/api/admin/mailboxes/${mailboxId}/access/${userId}`, { level }),
      onSuccess: refresh,
    }),
    removeAccess: useMutation({
      mutationFn: ({ mailboxId, userId }: { mailboxId: string; userId: string }) => request('DELETE', `/api/admin/mailboxes/${mailboxId}/access/${userId}`),
      onSuccess: refresh,
    }),
  };
}

export const recipientsApi = {
  /** People from the user's own mail whose name or address matches what has been typed. */
  suggest: async (term: string) =>
    (await request<{ recipients: RecipientSuggestion[] }>('GET', `/api/recipients?q=${encodeURIComponent(term)}`)).recipients,
  /** The people written to most lately, with their pictures. */
  frequent: async () => (await request<{ recipients: RecipientSuggestion[] }>('GET', '/api/recipients/frequent')).recipients,
};

export const draftsApi = {
  save: (id: string, input: DraftInput, opts?: { keepalive?: boolean }) =>
    request<{ draft: Draft }>('PUT', `/api/drafts/${id}`, input, opts),
  remove: (id: string) => request<void>('DELETE', `/api/drafts/${id}`),
  /** Sets the draft to be sent by itself at the given time. */
  schedule: async (id: string, sendAt: string, seen?: string) =>
    (await signedHere((signed) => request<{ draft: Draft }>('POST', `/api/drafts/${id}/schedule`, { sendAt, ...(seen ? { seen } : {}), ...(signed ? { smimeSigned: signed } : {}) }))).draft,
  /** Holds a message back for `seconds`, counted by the server, so it can still be undone. */
  holdBack: async (id: string, seconds: number, seen?: string) =>
    (await signedHere((signed) => request<{ draft: Draft }>('POST', `/api/drafts/${id}/schedule`, { inSeconds: seconds, ...(seen ? { seen } : {}), ...(signed ? { smimeSigned: signed } : {}) }))).draft,
  /** Takes over a reply a teammate is writing in a team conversation: it is this person's to write and send now. */
  takeOver: async (id: string) => (await request<{ draft: Draft }>('POST', `/api/drafts/${id}/take-over`)).draft,
  /** Cancels a scheduled send, leaving an ordinary draft. */
  cancelSchedule: async (id: string) => (await request<{ draft: Draft }>('DELETE', `/api/drafts/${id}/schedule`)).draft,
  removeAttachment: (id: string, attachmentId: string) =>
    request<void>('DELETE', `/api/drafts/${id}/attachments/${attachmentId}`),
  /** Copies the attachments of a received message onto the draft. */
  attachFrom: async (id: string, emailId: string) =>
    (await request<{ attachments: DraftAttachment[] }>('POST', `/api/drafts/${id}/attachments/from/${emailId}`, {})).attachments,
  /** Uploads one file as the raw request body. */
  async attach(id: string, file: File): Promise<DraftAttachment> {
    const params = new URLSearchParams({ filename: file.name, type: file.type || 'application/octet-stream' });
    let res: Response;
    try {
      res = await fetch(`/api/drafts/${id}/attachments?${params}`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/octet-stream', ...asHeader() },
        body: file,
      });
    } catch {
      throw new ApiRequestError(0, 'unreachable', t('Cannot reach the Dakiya server.'));
    }
    const data = (await res.json().catch(() => null)) as ({ attachment: DraftAttachment } & Partial<ApiError>) | null;
    if (!res.ok || !data) {
      throw new ApiRequestError(res.status, data?.error ?? 'error', data?.message ?? t('Could not attach {name}.', { name: file.name }));
    }
    return data.attachment;
  },
};

export const attachmentUrl = (emailId: string, index: number) => withAs(`/api/emails/${emailId}/attachments/${index}`);

/** Where a file attached to an event is opened or downloaded. */
export const eventFileUrl = (eventId: string, fileId: string) => withAs(`/api/calendar/events/${eventId}/attachments/${fileId}`);

/** Attaches one file to an event, as the raw request body. */
export async function attachToEvent(eventId: string, file: File): Promise<EventAttachment> {
  const params = new URLSearchParams({ filename: file.name, type: file.type || 'application/octet-stream' });
  let res: Response;
  try {
    res = await fetch(`/api/calendar/events/${eventId}/attachments?${params}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/octet-stream', ...asHeader() },
      body: file,
    });
  } catch {
    throw new ApiRequestError(0, 'unreachable', t('Cannot reach the Dakiya server.'));
  }
  const data = (await res.json().catch(() => null)) as ({ attachment: EventAttachment } & Partial<ApiError>) | null;
  if (!res.ok || !data) throw new ApiRequestError(res.status, data?.error ?? 'error', data?.message ?? t('Could not attach {name}.', { name: file.name }));
  return data.attachment;
}

export const removeEventFile = (eventId: string, fileId: string) => request<void>('DELETE', eventFileUrl(eventId, fileId));
/** The message as the mail server holds it, served as a .eml file. */
export const rawEmailUrl = (emailId: string) => withAs(`/api/emails/${emailId}/raw`);

/** The message's source as text, for "show original": the first `limit` bytes, and whether there was more. */
export async function fetchOriginal(emailId: string, limit = 1024 * 1024): Promise<{ text: string; cut: boolean }> {
  const res = await fetch(rawEmailUrl(emailId), { credentials: 'same-origin' });
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as Partial<ApiError> | null;
    throw new ApiRequestError(res.status, data?.error ?? 'error', (data?.message ? serverText(data.message, data.template, data.vars) : t('Request failed ({status}).', { status: res.status })), (data ?? {}) as Record<string, unknown>);
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  return { text: new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, limit)), cut: bytes.length > limit };
}

/** Unsubscribes from the list a message came from, the way its sender asks. */
export function useUnsubscribe() {
  return useMutation({ mutationFn: (emailId: string) => request<UnsubscribeResponse>('POST', `/api/emails/${emailId}/unsubscribe`, {}) });
}

/** A list of mail. A non-empty `search` replaces the view and looks through every folder. */
/** The time zone dates are shown in: the one chosen in Settings, or this device's. */
function zoneInUse(): string {
  const { timeZone } = getPrefs();
  return timeZone === 'auto' ? new Intl.DateTimeFormat().resolvedOptions().timeZone : timeZone;
}

/** A section of the inbox, when sections are on; `screener` keeps first-time senders out of the others. */
export interface InboxSection {
  section: 'primary' | 'newsletter' | 'receipt' | 'notification' | 'screener';
  screener: boolean;
}

/** `mailboxId` is the folder of the mailbox view, or with the tag view the tag's keyword. */
export function useEmails(view: EmailView, accountId: string | undefined, search = '', mailboxId?: string, conversations = false, inbox?: InboxSection, enabled = true, sort: 'date' | 'best' = 'date') {
  const client = useQueryClient();
  return useInfiniteQuery({
    enabled,
    // A search with no connection looks through what is held here, so it must run; its results are not kept.
    ...(search ? { networkMode: 'always' as const, gcTime: 5 * 60_000 } : {}),
    queryKey: ['emails', view, accountId ?? 'all', search, mailboxId ?? '', conversations, inbox?.section ?? '', inbox?.screener ?? false, search ? sort : 'date'],
    queryFn: ({ pageParam }) => {
      const params = new URLSearchParams({ view });
      if (view === 'mailbox' && mailboxId) params.set('mailboxId', mailboxId);
      if (view === 'tag' && mailboxId) params.set('tag', mailboxId);
      if (accountId) params.set('accountId', accountId);
      if (search) {
        params.set('q', search);
        // So that a date in the search means the reader's own day.
        params.set('tz', zoneInUse());
        if (sort === 'best') params.set('sort', 'best');
      }
      if (conversations) params.set('threads', '1');
      if (inbox && view === 'inbox' && !search) {
        params.set('section', inbox.section);
        if (inbox.screener) params.set('screener', '1');
      }
      if (pageParam) params.set('before', pageParam);
      // With no connection, a search looks through the mail held in the browser instead.
      const kept = () => searchKept(client, search, { accountId, mailboxId: view === 'mailbox' ? mailboxId : undefined });
      if (search && typeof navigator !== 'undefined' && !navigator.onLine) return pageParam ? { emails: [] } : kept();
      return request<EmailListResponse>('GET', `/api/emails?${params}`).catch((err: unknown) => {
        if (search && !pageParam && err instanceof ApiRequestError && err.status === 0) return kept();
        throw err;
      });
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextBefore,
    refetchInterval: 30_000,
    // Keep the previous results on screen while the next keystroke's results load.
    placeholderData: (previous) => previous,
  });
}

/** S/MIME: one's certificates, others' known, and each sending address's defaults. */
/** One's S/MIME certificates and settings; asked for only when one's role allows S/MIME. */
export function useSmime(enabled = true) {
  return useQuery({ queryKey: ['smime'], queryFn: () => request<SmimeOverview>('GET', '/api/smime'), staleTime: 60_000, enabled });
}

export function useSmimeMutations() {
  const client = useQueryClient();
  const done = (value: SmimeOverview) => client.setQueryData(['smime'], value);
  return {
    addCertificate: useMutation({ mutationFn: (body: { p12: string; password: string }) => request<SmimeOverview>('POST', '/api/smime/certificates', body), onSuccess: done }),
    removeCertificate: useMutation({ mutationFn: (id: string) => request<SmimeOverview>('DELETE', `/api/smime/certificates/${id}`), onSuccess: done }),
    addContact: useMutation({ mutationFn: (certificate: string) => request<SmimeOverview>('POST', '/api/smime/contacts', { certificate }), onSuccess: done }),
    removeContact: useMutation({ mutationFn: (email: string) => request<SmimeOverview>('DELETE', `/api/smime/contacts/${encodeURIComponent(email)}`), onSuccess: done }),
    setDefaults: useMutation({ mutationFn: ({ id, sign, encrypt }: { id: string; sign: boolean; encrypt: boolean }) => request<SmimeOverview>('PUT', `/api/smime/identities/${id}`, { sign, encrypt }), onSuccess: done }),
  };
}
