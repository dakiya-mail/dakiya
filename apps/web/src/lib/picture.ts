import { useState, type CSSProperties, type SyntheticEvent } from 'react';

/**
 * What a picture with see-through parts is drawn in: near-black artwork (a black logo), near-white, or colour. Only
 * near-black on the dark theme and near-white on the light one would vanish, so only those get a backing there;
 * colour shows on either and is drawn on nothing. A picture with no see-through parts is left as it is (undefined).
 */
export type Backing = 'light' | 'dark' | 'colour' | undefined;

/**
 * What a picture's pixels (RGBA, as a canvas gives them) call for. Near-black is artwork whose strongest channel is
 * low, so a saturated red or blue still counts as colour; near-white is artwork whose weakest channel is high.
 */
export function backingFromPixels(data: ArrayLike<number>): Backing {
  let clear = 0;
  let weight = 0;
  let strongest = 0;
  let weakest = 0;
  const pixels = Math.floor(data.length / 4);
  for (let i = 0; i < pixels; i++) {
    const alpha = data[i * 4 + 3]! / 255;
    if (alpha < 0.9) clear += 1;
    if (alpha === 0) continue;
    const [r, g, b] = [data[i * 4]!, data[i * 4 + 1]!, data[i * 4 + 2]!];
    strongest += (alpha * Math.max(r, g, b)) / 255;
    weakest += (alpha * Math.min(r, g, b)) / 255;
    weight += alpha;
  }
  // A few soft edges are not see-through enough to matter.
  if (pixels === 0 || clear / pixels < 0.03 || weight === 0) return undefined;
  if (strongest / weight < 0.3) return 'light';
  if (weakest / weight > 0.8) return 'dark';
  return 'colour';
}

/** What each picture was found to need, by address, so a picture shown again is not looked at again. */
const found = new Map<string, Backing>();

/** Looks at a loaded picture, small, for what it needs. A picture that cannot be read (from elsewhere) gets nothing. */
export function backingOf(img: HTMLImageElement): Backing {
  const known = found.get(img.currentSrc || img.src);
  if (found.has(img.currentSrc || img.src)) return known;
  let backing: Backing;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 32;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (context) {
      context.drawImage(img, 0, 0, 32, 32);
      backing = backingFromPixels(context.getImageData(0, 0, 32, 32).data);
    }
  } catch {
    backing = undefined;
  }
  found.set(img.currentSrc || img.src, backing);
  return backing;
}

/**
 * The backing's colour, from the theme: near-black artwork gets the light backing where the theme is dark (and none
 * where it is light), near-white the dark backing where the theme is light; colour gets none, not even the grey an
 * empty picture has.
 */
export const backingStyle = (backing: Backing): CSSProperties =>
  backing === 'light'
    ? { backgroundColor: 'var(--dk-behind-dark-art)' }
    : backing === 'dark'
      ? { backgroundColor: 'var(--dk-behind-light-art)' }
      : backing === 'colour'
        ? { backgroundColor: 'transparent' }
        : {};

/** For an <img>: its backing's style, worked out once the picture has loaded. */
export function usePictureBacking(src: string | undefined): { style: CSSProperties; onLoad: (event: SyntheticEvent<HTMLImageElement>) => void } {
  const [backing, setBacking] = useState<{ src: string | undefined; is: Backing }>({ src, is: src ? found.get(src) : undefined });
  const is = backing.src === src ? backing.is : src ? found.get(src) : undefined;
  return { style: backingStyle(is), onLoad: (event) => setBacking({ src, is: backingOf(event.currentTarget) }) };
}
