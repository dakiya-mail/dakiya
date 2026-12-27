/**
 * Percent-decoding that does not throw. decodeURI and decodeURIComponent throw on a broken escape (`%E0%A4`, `%zz`),
 * and the text decoded here comes from outside: a request's path, an href in a DAV report, a link in someone's mail.
 */
export function decodeComponent(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

export function decodePath(text: string): string | undefined {
  try {
    return decodeURI(text);
  } catch {
    return undefined;
  }
}
