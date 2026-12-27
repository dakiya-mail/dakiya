import type { Contact } from '@dakiya/shared';
import { CardDavError, type RemoteCard } from './carddav.js';
import { parseVcards, toVcards } from './contacts.js';
import { filled, say } from './said.js';

/**
 * Microsoft's contacts (Outlook.com, Hotmail, Live and Microsoft 365), through Microsoft Graph, since Microsoft offers
 * no CardDAV. Each contact is turned into a vCard on the way in and back on the way out, so the contact sync treats it
 * like any address book: the default Contacts folder and each folder of the account is one book. Pictures are not
 * brought across.
 */

const GRAPH = 'https://graph.microsoft.com/v1.0';
const FIELDS = 'id,changeKey,displayName,givenName,surname,emailAddresses,businessPhones,homePhones,mobilePhone,companyName,jobTitle,businessHomePage,birthday,personalNotes,homeAddress,businessAddress,lastModifiedDateTime';

interface GraphAddress {
  street?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  countryOrRegion?: string;
}

export interface GraphContact {
  id: string;
  '@odata.etag'?: string;
  changeKey?: string;
  displayName?: string;
  givenName?: string;
  surname?: string;
  emailAddresses?: { name?: string; address?: string }[];
  businessPhones?: string[];
  homePhones?: string[];
  mobilePhone?: string | null;
  companyName?: string | null;
  jobTitle?: string | null;
  businessHomePage?: string | null;
  birthday?: string | null;
  personalNotes?: string | null;
  homeAddress?: GraphAddress;
  businessAddress?: GraphAddress;
  lastModifiedDateTime?: string;
}

const addressText = (a: GraphAddress | undefined) =>
  a ? [a.street, [a.city, a.state, a.postalCode].filter(Boolean).join(' '), a.countryOrRegion].map((p) => p?.trim()).filter(Boolean).join(', ') : '';

/** A Graph contact as a vCard, as the contact sync reads cards; REV says when it last changed, for "newer wins". */
export function cardOfGraph(contact: GraphContact): string {
  const emails = (contact.emailAddresses ?? []).map((e) => e.address?.trim().toLowerCase() ?? '').filter((e) => e.includes('@'));
  const phones = [
    ...(contact.mobilePhone ? [{ phone: contact.mobilePhone, label: 'mobile' }] : []),
    ...(contact.businessPhones ?? []).map((phone) => ({ phone, label: 'work' })),
    ...(contact.homePhones ?? []).map((phone) => ({ phone, label: 'home' })),
  ].filter((p) => p.phone.trim());
  const home = addressText(contact.homeAddress);
  const shaped: Contact & { uid: string } = {
    id: contact.id,
    uid: contact.id,
    name: (contact.displayName || [contact.givenName, contact.surname].filter(Boolean).join(' ')).trim(),
    email: emails[0] ?? '',
    moreEmails: emails.slice(1),
    phone: phones[0]?.phone ?? '',
    morePhones: phones.slice(1).map((p) => p.phone),
    phoneLabels: phones.map((p) => p.label),
    company: contact.companyName ?? '',
    jobTitle: contact.jobTitle ?? '',
    address: home || addressText(contact.businessAddress),
    website: contact.businessHomePage ?? '',
    birthday: contact.birthday ? contact.birthday.slice(0, 10) : '',
    notes: contact.personalNotes ?? '',
  };
  const card = toVcards([shaped]);
  const rev = contact.lastModifiedDateTime ? `REV:${new Date(contact.lastModifiedDateTime).toISOString().replace(/\.\d{3}/, '')}\r\n` : '';
  return card.replace(/END:VCARD\s*$/, `${rev}END:VCARD\r\n`);
}

/** A vCard as Graph takes a contact. What Dakiya keeps of a contact is all Graph is told; the rest there stays. */
export function graphOfCard(card: string): Record<string, unknown> {
  const parsed = parseVcards(card, { withoutEmail: true })[0];
  if (!parsed) throw new CardDavError(say('The contact could not be read to send to Microsoft.'));
  const words = (parsed.name ?? '').trim().split(/\s+/).filter(Boolean);
  const emails = [parsed.email ?? '', ...(parsed.moreEmails ?? [])].map((e) => e.trim()).filter(Boolean);
  const phones = [parsed.phone ?? '', ...(parsed.morePhones ?? [])].map((phone, i) => ({ phone: phone.trim(), label: parsed.phoneLabels?.[i] ?? '' })).filter((p) => p.phone);
  const mobile = phones.find((p) => p.label === 'mobile');
  return {
    displayName: parsed.name ?? '',
    givenName: words.length > 1 ? words.slice(0, -1).join(' ') : (words[0] ?? ''),
    surname: words.length > 1 ? words[words.length - 1] : '',
    emailAddresses: emails.slice(0, 3).map((address) => ({ address, name: parsed.name || address })),
    mobilePhone: mobile?.phone ?? null,
    businessPhones: phones.filter((p) => p !== mobile && p.label !== 'home').map((p) => p.phone),
    homePhones: phones.filter((p) => p !== mobile && p.label === 'home').map((p) => p.phone),
    companyName: parsed.company ?? '',
    jobTitle: parsed.jobTitle ?? '',
    businessHomePage: parsed.website ?? '',
    personalNotes: parsed.notes ?? '',
    homeAddress: parsed.address ? { street: parsed.address } : {},
    ...(parsed.birthday ? { birthday: `${parsed.birthday}T11:59:00Z` } : { birthday: null }),
  };
}

export class MicrosoftContactsRemote {
  /** Contacts read by the last listing of each book, so fetching them asks nothing more. */
  private readonly listed = new Map<string, GraphContact>();

  constructor(
    private readonly token: () => Promise<string>,
    private readonly doFetch: typeof fetch = fetch,
  ) {}

  private async call(method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
    let response: Response;
    try {
      response = await this.doFetch(url, {
        method,
        headers: { authorization: `Bearer ${await this.token()}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new CardDavError(filled(say('Microsoft\'s contacts could not be reached: {reason}.'), { reason: err instanceof Error ? err.message : 'no answer' }));
    }
    if (response.status === 401) throw new CardDavError(say('Microsoft no longer lets Dakiya into the contacts: allow it again under Contact accounts.'), 401);
    return response;
  }

  /** `doing` is the whole message, marked with say(), with a `{reason}`: Microsoft's own words, or its status. */
  private async json<T>(response: Response, doing: string): Promise<T> {
    if (!response.ok) {
      const detail = ((await response.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message;
      throw new CardDavError(filled(doing, { reason: detail?.slice(0, 200) || String(response.status) }), response.status);
    }
    return (await response.json()) as T;
  }

  /** The default Contacts folder, then each other folder of the account. */
  async discover(): Promise<{ href: string; name: string }[]> {
    const folders = await this.json<{ value: { id: string; displayName?: string }[] }>(await this.call('GET', `${GRAPH}/me/contactFolders?$top=100`), say('Microsoft\'s contacts would not list its folders: {reason}.'));
    return [
      { href: `${GRAPH}/me/contacts`, name: 'Contacts' },
      ...folders.value.map((f) => ({ href: `${GRAPH}/me/contactFolders/${encodeURIComponent(f.id)}/contacts`, name: (f.displayName || 'Contacts').slice(0, 60) })),
    ];
  }

  private hrefOf(contact: GraphContact) {
    return `${GRAPH}/me/contacts/${encodeURIComponent(contact.id)}`;
  }

  private etagOf(contact: GraphContact) {
    return contact['@odata.etag'] ?? contact.changeKey ?? '';
  }

  async list(book: string): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    let next: string | undefined = `${book}?$select=${FIELDS}&$top=200`;
    for (let page = 0; next && page < 25; page += 1) {
      const data: { value: GraphContact[]; '@odata.nextLink'?: string } = await this.json(await this.call('GET', next), say('Microsoft\'s contacts would not list its contacts: {reason}.'));
      for (const contact of data.value) {
        const href = this.hrefOf(contact);
        this.listed.set(href, contact);
        found.set(href, this.etagOf(contact));
      }
      next = data['@odata.nextLink'];
    }
    return found;
  }

  async fetch(_book: string, hrefs: string[]): Promise<RemoteCard[]> {
    const cards: RemoteCard[] = [];
    for (const href of hrefs) {
      let contact = this.listed.get(href);
      if (!contact) {
        const response = await this.call('GET', `${href}?$select=${FIELDS}`);
        if (response.status === 404) continue;
        contact = await this.json<GraphContact>(response, say('Microsoft\'s contacts would not give the contact: {reason}.'));
      }
      cards.push({ href, etag: this.etagOf(contact), card: cardOfGraph(contact) });
    }
    return cards;
  }

  /** Changes a contact over the version given; 'conflict' when it changed there in the meantime. */
  async put(href: string, card: string, opts: { etag?: string; create?: boolean } = {}): Promise<string | 'conflict'> {
    const response = await this.call('PATCH', href, graphOfCard(card), opts.etag ? { 'if-match': opts.etag } : {});
    if (response.status === 412) return 'conflict';
    if (response.status === 404) return 'conflict';
    return this.etagOf(await this.json<GraphContact>(response, say('Microsoft\'s contacts would not take the contact: {reason}.')));
  }

  /** Makes a new contact in a book; Microsoft chooses where it lives. */
  async create(book: string, card: string): Promise<{ href: string; etag: string }> {
    const made = await this.json<GraphContact>(await this.call('POST', book, graphOfCard(card)), say('Microsoft\'s contacts would not take the contact: {reason}.'));
    return { href: this.hrefOf(made), etag: this.etagOf(made) };
  }

  async remove(href: string): Promise<void> {
    const response = await this.call('DELETE', href);
    if (!response.ok && response.status !== 404 && response.status !== 410) await this.json(response, say('Microsoft\'s contacts would not delete the contact: {reason}.'));
  }

  /** The book's most recently changed contact: new and changed contacts show in it; a deletion waits for the quarter hour. */
  async fingerprint(book: string): Promise<string | undefined> {
    try {
      const response = await this.call('GET', `${book}?$select=id,lastModifiedDateTime&$orderby=lastModifiedDateTime desc&$top=1`);
      if (!response.ok) return undefined;
      const [latest] = ((await response.json()) as { value?: GraphContact[] }).value ?? [];
      return latest ? `${latest.id}@${latest.lastModifiedDateTime ?? ''}` : 'empty';
    } catch {
      return undefined;
    }
  }
}
