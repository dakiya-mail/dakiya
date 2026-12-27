/**
 * A browser may hold a few sign-ins at once: an administrator's and their mail, say. Each tab shows one of them,
 * kept in the tab's own session storage, so two tabs can show two people side by side. Every request says which:
 * a header from `request()`, or `as` in the address for pictures, files, downloads and live updates, which cannot
 * carry a header. A tab that has not chosen gets the first sign-in allowed to do what it asks.
 */

const KEY = 'dakiya.as';

/** A tab opened as someone (from "Open in new tab", or after adding them) arrives with ?as=; it is kept and taken off. */
(() => {
  try {
    const params = new URLSearchParams(location.search);
    const asked = params.get('as');
    if (!asked) return;
    sessionStorage.setItem(KEY, asked);
    params.delete('as');
    const rest = params.toString();
    history.replaceState(history.state, '', location.pathname + (rest ? `?${rest}` : '') + location.hash);
  } catch {
    // No storage (a locked-down browser): the tab shows the first sign-in.
  }
})();

/** Whom this tab is for, when it chose. */
export function tabUser(): string | undefined {
  try {
    return sessionStorage.getItem(KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function setTabUser(id: string | undefined): void {
  try {
    if (id) sessionStorage.setItem(KEY, id);
    else sessionStorage.removeItem(KEY);
  } catch {
    // As above.
  }
}

/** The header that says whom a request is for. */
export function asHeader(): Record<string, string> {
  const id = tabUser();
  return id ? { 'x-dakiya-as': id } : {};
}

/** An address of Dakiya's own (/api/…) saying whom it is for; anything else as it is. */
export function withAs(url: string): string {
  const id = tabUser();
  if (!id || !url.startsWith('/api/')) return url;
  return `${url}${url.includes('?') ? '&' : '?'}as=${encodeURIComponent(id)}`;
}

/** Shows another of this browser's sign-ins in this tab. */
export function switchTo(id: string): void {
  setTabUser(id);
  location.assign('/');
}

/** Opens another of this browser's sign-ins in a new tab, leaving this one as it is. */
export function openInNewTab(id: string): void {
  window.open(`/?as=${encodeURIComponent(id)}`, '_blank', 'noopener');
}
