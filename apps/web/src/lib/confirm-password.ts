/**
 * The server asks for the password again before a new way to sign in is added (403 `confirm_password`). The request
 * waits here while `ConfirmPassword` asks for it, and is then sent again.
 */
type Asker = () => Promise<boolean>;

let asker: Asker | undefined;
let asking: Promise<boolean> | undefined;

/** Sets who asks, while on screen. Returns what takes it back. */
export function setPasswordAsker(ask: Asker): () => void {
  asker = ask;
  return () => {
    if (asker === ask) asker = undefined;
  };
}

/** Asks for the password: true once the server took it, false when it was called off. Requests made together ask once. */
export function askPassword(): Promise<boolean> {
  if (!asker) return Promise.resolve(false);
  asking ??= asker().finally(() => {
    asking = undefined;
  });
  return asking;
}
