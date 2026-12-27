/**
 * Tracking codes added to links: the bits of an address that tell the sender's analytics who clicked, from which
 * mail, and when, while the page opens the same without them. Only names well known to be tracking are taken off;
 * anything a page might need stays.
 */
const TRACKING = [
  /^utm_/i,
  /^(fbclid|gclid|gclsrc|dclid|gbraid|wbraid|msclkid|yclid|twclid|ttclid|li_fat_id|igshid|epik)$/i,
  /^(mc_cid|mc_eid)$/i,
  /^(_hsenc|_hsmi|__hssc|__hstc|__hsfp|hsctatracking)$/i,
  /^(mkt_tok|oly_anon_id|oly_enc_id|vero_id|vero_conv|ck_subscriber_id|ml_subscriber|ml_subscriber_hash|rb_clickid|s_kwcid|ef_id|_kx|_bta_tid|_bta_c|wickedid|sc_cid|cmpid)$/i,
  /^(mtm_|pk_)/i,
];

/** A link with its tracking codes taken off, and how many there were. An address that is not a web page is left as it is. */
export function withoutTracking(href: string): { href: string; removed: number } {
  if (!/^https?:\/\//i.test(href)) return { href, removed: 0 };
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { href, removed: 0 };
  }
  const names = [...new Set([...url.searchParams.keys()])].filter((name) => TRACKING.some((pattern) => pattern.test(name)));
  if (names.length === 0) return { href, removed: 0 };
  for (const name of names) url.searchParams.delete(name);
  // An address left with an empty "?" reads as it would have without the codes.
  return { href: url.toString().replace(/\?(?=#|$)/, ''), removed: names.length };
}
