import { t } from './i18n';

/**
 * The name of each colour Dakiya offers as a swatch (folders, tags, accounts, calendars, text and highlight), for
 * screen readers and tooltips. A colour not offered is said by its code. Named on each call, in the language now chosen.
 * The phone's are the same (ui/Colours.kt).
 */
export function colourName(hex: string): string {
  switch (hex.toLowerCase()) {
    // Folders, tags, accounts and calendars (FOLDER_COLORS and ACCOUNT_COLORS), and the shared calendars' own.
    case '#e5604d': return t('Red');
    case '#e8894a': case '#e8825a': return t('Orange');
    case '#d9a938': case '#e0a040': return t('Gold');
    case '#a8b545': return t('Olive');
    case '#58b368': case '#5fb760': return t('Green');
    case '#3fb7a0': case '#3fb5a3': return t('Teal');
    case '#4bb4d1': return t('Cyan');
    case '#6fb1ff': return t('Sky blue');
    case '#6f8df7': case '#4f9cf0': return t('Blue');
    case '#8f8df5': return t('Periwinkle');
    case '#b07fe8': case '#b47ad8': return t('Purple');
    case '#d58fd0': return t('Orchid');
    case '#e57fa3': case '#e2637f': return t('Pink');
    case '#b98a6a': return t('Brown');
    case '#8c98a8': return t('Slate');
    case '#c9ccd2': return t('Silver');
    // Text colours while writing.
    case '#d93025': return t('Red');
    case '#e8710a': return t('Orange');
    case '#b06000': return t('Brown');
    case '#188038': return t('Green');
    case '#129eaf': return t('Teal');
    case '#1a73e8': return t('Blue');
    case '#9334e6': return t('Purple');
    case '#c5221f': return t('Dark red');
    case '#5f6368': return t('Grey');
    // Highlights while writing.
    case '#fff475': return t('Yellow');
    case '#fbbc04': return t('Amber');
    case '#ccff90': return t('Light green');
    case '#a7ffeb': return t('Mint');
    case '#cbf0f8': return t('Light cyan');
    case '#aecbfa': return t('Light blue');
    case '#d7aefb': return t('Lavender');
    case '#fdcfe8': return t('Light pink');
    case '#e8eaed': return t('Light grey');
    default: return t('Colour {color}', { color: hex });
  }
}
