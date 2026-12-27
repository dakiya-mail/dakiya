/**
 * Folder names as people see them versus paths as mail servers store them.
 * A server may use "/" or "." between levels and may keep every folder inside
 * INBOX; a name like "Shopping/Receipts" hides both differences.
 */

export interface FolderRef {
  path: string;
  role: string | null;
  delimiter: string;
}

/** The folder's levels with a leading INBOX container removed. */
function visibleParts(box: FolderRef): string[] {
  const parts = box.path.split(box.delimiter);
  return parts.length > 1 && parts[0]!.toUpperCase() === 'INBOX' ? parts.slice(1) : parts;
}

/** A folder's name as shown to people, with "/" between levels on every server. */
export function visibleName(box: FolderRef): string {
  return visibleParts(box).join('/');
}

/** Tidies a typed folder name: trims each level and drops empty ones. */
export function normalizeFolderName(name: string): string {
  return name
    .split('/')
    .map((part) => part.trim())
    .filter(Boolean)
    .join('/');
}

/** The account's own folder with this visible name, compared without regard to case. */
export function findFolder<T extends FolderRef>(folders: T[], name: string): T | undefined {
  const wanted = normalizeFolderName(name).toLowerCase();
  return folders.find((box) => !box.role && visibleName(box).toLowerCase() === wanted);
}

/** Where a new folder with this visible name belongs on a server that already has `folders`. */
export function serverPathFor(folders: FolderRef[], name: string): string {
  const delimiter = folders[0]?.delimiter ?? '/';
  // Some servers keep every folder inside INBOX; follow whatever the existing folders do.
  const others = folders.filter((box) => box.role !== 'inbox');
  const insideInbox = others.length > 0 && others.every((box) => box.path.startsWith(`INBOX${delimiter}`));
  return (insideInbox ? `INBOX${delimiter}` : '') + normalizeFolderName(name).split('/').join(delimiter);
}
