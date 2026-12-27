/**
 * Messages for people that reach them by way of a variable, a constant or a thrown error rather than written in
 * `fail(…)` itself. `say` returns it as it is: it marks the message so the web and phone apps' translation tests find it
 * and ask for its French, Hindi and Punjabi.
 */
export function say(message: string): string {
  SAID.add(message);
  return message;
}

/** Every message marked so far: a request's check that fails with one of these sends it alone, for the apps to translate. */
const SAID = new Set<string>();
export const isSaid = (message: string): boolean => SAID.has(message);

/** A message with `{name}` in it and the values to fill it with, kept apart so the apps can translate it first. */
export interface Said {
  message: string;
  vars?: Record<string, string>;
}

/** The message filled in, in English: for logs, stored failures and anything else read as it is. */
export function filled(message: string, vars?: Record<string, string | number>): string {
  if (!vars) return message;
  return message.replace(/\{(\w+)\}/g, (whole, name: string) => (name in vars ? String(vars[name]) : whole));
}
