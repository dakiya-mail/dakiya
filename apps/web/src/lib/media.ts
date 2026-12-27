import { useSyncExternalStore } from 'react';
import { t } from './i18n';

/** Whether a CSS media query currently matches. Follows window resizes and device rotation. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = window.matchMedia(query);
      list.addEventListener('change', onChange);
      return () => list.removeEventListener('change', onChange);
    },
    () => window.matchMedia(query).matches,
  );
}

/** From this width up the sidebar is always visible; below it, it slides in as a drawer. */
export const DESKTOP_QUERY = '(min-width: 1024px)';

/**
 * A picture file made small enough to live inside a signature: at most `maxWidth` pixels wide, as a `data:`
 * address. Photos become JPEG, anything with transparency stays PNG. Rejects files that are not pictures.
 */
export async function pictureForSignature(file: File, maxWidth = 600): Promise<string> {
  if (!/^image\/(png|jpeg|gif|webp)$/i.test(file.type)) throw new Error(t('Choose a PNG, JPEG, GIF or WebP picture.'));
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxWidth / bitmap.width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const png = canvas.toDataURL('image/png');
  // A logo stays a crisp PNG; a photo is far smaller as JPEG.
  return file.type === 'image/jpeg' || png.length > 200_000 ? canvas.toDataURL('image/jpeg', 0.85) : png;
}
