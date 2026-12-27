/**
 * Times typed in words, for snoozing and sending later: "tomorrow 9am", "in 2 hours", "friday 14:30", "next week",
 * "oct 12 3pm", "2026-10-12". Read in this device's local time. A day with no time means 8:00, the hour the other
 * choices use for a morning. Only times in the future are given back.
 *
 * English is always read; French, Hindi and Punjabi are read too when the app is in that language ("demain 9 h",
 * "vendredi prochain", "कल सुबह 9 बजे", "2 ਘੰਟਿਆਂ ਵਿੱਚ"), by putting their words into the English ones first.
 */

export type WhenLanguage = 'en' | 'fr' | 'hi' | 'pa';

/** A word of another language put after its noun that is "next" before it in English: "vendredi prochain". */
const NEXT_AFTER = '<next>';
/** A word that makes an amount a span from now when it ends the words: "2 घंटे में", "2 ਘੰਟਿਆਂ ਵਿੱਚ". */
const LATER = '<later>';

/** Each language's words and phrases, as the English the reading knows; '' drops a word. Accents and nuktas are ignored. */
const WORDS: Record<Exclude<WhenLanguage, 'en'>, Record<string, string>> = {
  fr: {
    "aujourd'hui": 'today', demain: 'tomorrow', 'après-demain': 'day after tomorrow', 'après demain': 'day after tomorrow',
    matin: 'morning', 'après-midi': 'afternoon', "l'après-midi": 'afternoon', soir: 'evening', nuit: 'night',
    'ce soir': 'this evening', 'cette nuit': 'tonight', midi: 'noon', minuit: 'midnight',
    dimanche: 'sunday', dim: 'sunday', lundi: 'monday', lun: 'monday', mardi: 'tuesday', mar: 'tuesday',
    mercredi: 'wednesday', mer: 'wednesday', jeudi: 'thursday', jeu: 'thursday', vendredi: 'friday', ven: 'friday',
    samedi: 'saturday', sam: 'saturday',
    janvier: 'january', janv: 'january', février: 'february', févr: 'february', fév: 'february', mars: 'march',
    avril: 'april', avr: 'april', mai: 'may', juin: 'june', juillet: 'july', juil: 'july', août: 'august',
    septembre: 'september', sept: 'september', octobre: 'october', novembre: 'november', décembre: 'december', déc: 'december',
    semaine: 'week', semaines: 'weeks', 'week-end': 'weekend', dans: 'in', heure: 'hours', heures: 'hours',
    minute: 'minutes', minutes: 'minutes', min: 'minutes', jour: 'days', jours: 'days',
    'une demi-heure': '30 minutes', 'demi-heure': '30 minutes', un: '1', une: '1',
    ce: 'this', cet: 'this', cette: 'this', prochain: NEXT_AFTER, prochaine: NEXT_AFTER,
    à: 'at', le: '', la: '', du: '', de: '',
  },
  hi: {
    आज: 'today', कल: 'tomorrow', परसों: 'day after tomorrow',
    सुबह: 'morning', सवेरे: 'morning', दोपहर: 'afternoon', शाम: 'evening', रात: 'night', 'आधी रात': 'midnight',
    रविवार: 'sunday', सोमवार: 'monday', मंगलवार: 'tuesday', बुधवार: 'wednesday', गुरुवार: 'thursday', बृहस्पतिवार: 'thursday',
    शुक्रवार: 'friday', शनिवार: 'saturday',
    जनवरी: 'january', फ़रवरी: 'february', मार्च: 'march', अप्रैल: 'april', मई: 'may', जून: 'june', जुलाई: 'july',
    अगस्त: 'august', सितंबर: 'september', सितम्बर: 'september', अक्टूबर: 'october', अक्तूबर: 'october',
    नवंबर: 'november', नवम्बर: 'november', दिसंबर: 'december', दिसम्बर: 'december',
    घंटे: 'hours', घंटा: 'hours', घंटों: 'hours', मिनट: 'minutes', मिनटों: 'minutes', दिन: 'days', दिनों: 'days',
    हफ़्ते: 'week', हफ़्ता: 'week', हफ़्तों: 'weeks', सप्ताह: 'week', 'आधे घंटे': '30 minutes', 'आधा घंटा': '30 minutes',
    में: LATER, बाद: LATER, 'के बाद': LATER, अगले: 'next', अगला: 'next', अगली: 'next', इस: 'this',
    वीकेंड: 'weekend', सप्ताहांत: 'weekend', एक: '1', को: '',
    // Written in Latin letters, as many type them.
    aaj: 'today', aj: 'today', kal: 'tomorrow', kall: 'tomorrow', parso: 'day after tomorrow',
    parson: 'day after tomorrow', parsoon: 'day after tomorrow', parsun: 'day after tomorrow', subah: 'morning',
    subha: 'morning', suba: 'morning', savere: 'morning', sawere: 'morning', dopahar: 'afternoon',
    dopehar: 'afternoon', dopaher: 'afternoon', dupahar: 'afternoon', dupehar: 'afternoon', sham: 'evening',
    shaam: 'evening', raat: 'night', rat: 'night', 'aadhi raat': 'midnight', 'adhi raat': 'midnight',
    ravivar: 'sunday', raviwar: 'sunday', itvar: 'sunday', itwar: 'sunday', somvar: 'monday', somwar: 'monday',
    mangalvar: 'tuesday', mangalwar: 'tuesday', budhvar: 'wednesday', budhwar: 'wednesday', guruvar: 'thursday',
    guruwar: 'thursday', brihaspativar: 'thursday', shukravar: 'friday', shukrawar: 'friday', shukarvar: 'friday',
    shukarwar: 'friday', shanivar: 'saturday', shaniwar: 'saturday', janvari: 'january', janwari: 'january',
    farvari: 'february', farwari: 'february', pharvari: 'february', aprail: 'april', julai: 'july', agast: 'august',
    sitambar: 'september', situmbar: 'september', aktubar: 'october', aktoobar: 'october', navambar: 'november',
    navumbar: 'november', disambar: 'december', disumbar: 'december', ghante: 'hours', ghanta: 'hours',
    ghanton: 'hours', ghantey: 'hours', minat: 'minutes', minaton: 'minutes', din: 'days', dino: 'days', dinon: 'days',
    hafte: 'week', hafta: 'week', hafton: 'week', haftey: 'week', saptah: 'week', 'aadhe ghante': '30 minutes',
    'aadha ghanta': '30 minutes', 'adhe ghante': '30 minutes', 'adha ghanta': '30 minutes', me: LATER, mein: LATER,
    main: LATER, baad: LATER, bad: LATER, 'ke baad': LATER, agle: 'next', agla: 'next', agli: 'next', is: 'this',
    ek: '1', ko: '',
  },
  pa: {
    ਅੱਜ: 'today', ਕੱਲ੍ਹ: 'tomorrow', ਕੱਲ: 'tomorrow', ਭਲਕੇ: 'tomorrow', ਪਰਸੋਂ: 'day after tomorrow',
    ਸਵੇਰੇ: 'morning', ਸਵੇਰ: 'morning', ਦੁਪਹਿਰ: 'afternoon', ਦੁਪਹਿਰੇ: 'afternoon', ਸ਼ਾਮ: 'evening', ਸ਼ਾਮੀਂ: 'evening',
    ਰਾਤ: 'night', ਰਾਤੀਂ: 'night', 'ਅੱਧੀ ਰਾਤ': 'midnight',
    ਐਤਵਾਰ: 'sunday', ਸੋਮਵਾਰ: 'monday', ਮੰਗਲਵਾਰ: 'tuesday', ਬੁੱਧਵਾਰ: 'wednesday', ਵੀਰਵਾਰ: 'thursday', ਸ਼ੁੱਕਰਵਾਰ: 'friday',
    ਸ਼ਨੀਵਾਰ: 'saturday', ਸ਼ਨਿੱਚਰਵਾਰ: 'saturday',
    ਜਨਵਰੀ: 'january', ਫ਼ਰਵਰੀ: 'february', ਮਾਰਚ: 'march', ਅਪ੍ਰੈਲ: 'april', ਅਪਰੈਲ: 'april', ਮਈ: 'may', ਜੂਨ: 'june',
    ਜੁਲਾਈ: 'july', ਅਗਸਤ: 'august', ਸਤੰਬਰ: 'september', ਅਕਤੂਬਰ: 'october', ਨਵੰਬਰ: 'november', ਦਸੰਬਰ: 'december',
    ਘੰਟੇ: 'hours', ਘੰਟਾ: 'hours', ਘੰਟਿਆਂ: 'hours', ਮਿੰਟ: 'minutes', ਮਿੰਟਾਂ: 'minutes', ਦਿਨ: 'days', ਦਿਨਾਂ: 'days',
    ਹਫ਼ਤੇ: 'week', ਹਫ਼ਤਾ: 'week', ਹਫ਼ਤਿਆਂ: 'weeks', 'ਅੱਧੇ ਘੰਟੇ': '30 minutes', 'ਅੱਧਾ ਘੰਟਾ': '30 minutes',
    ਵਿੱਚ: LATER, ਬਾਅਦ: LATER, 'ਤੋਂ ਬਾਅਦ': LATER, ਅਗਲੇ: 'next', ਅਗਲਾ: 'next', ਅਗਲੀ: 'next', ਇਸ: 'this',
    ਵੀਕਐਂਡ: 'weekend', ਇੱਕ: '1', ਨੂੰ: '',
    // Written in Latin letters, as many type them.
    ajj: 'today', aj: 'today', aaj: 'today', kal: 'tomorrow', kall: 'tomorrow', kalh: 'tomorrow', kallh: 'tomorrow',
    bhalke: 'tomorrow', parson: 'day after tomorrow', parso: 'day after tomorrow', parsoon: 'day after tomorrow',
    savere: 'morning', sawere: 'morning', saver: 'morning', dupahir: 'afternoon', dupehar: 'afternoon',
    dupaihar: 'afternoon', dupahire: 'afternoon', dupehre: 'afternoon', dopahar: 'afternoon', sham: 'evening',
    shaam: 'evening', shami: 'evening', shaami: 'evening', raat: 'night', rat: 'night', raati: 'night',
    raatin: 'night', 'addhi raat': 'midnight', 'adhi raat': 'midnight', aitvar: 'sunday', aitwar: 'sunday',
    etvar: 'sunday', etwar: 'sunday', somvar: 'monday', somwar: 'monday', mangalvar: 'tuesday', mangalwar: 'tuesday',
    budhvar: 'wednesday', budhwar: 'wednesday', buddhvar: 'wednesday', veervar: 'thursday', veerwar: 'thursday',
    virvar: 'thursday', virwar: 'thursday', shukarvar: 'friday', shukarwar: 'friday', shukkarvar: 'friday',
    shukravar: 'friday', shanivar: 'saturday', shaniwar: 'saturday', shanicharvar: 'saturday', sanicharvar: 'saturday',
    janvari: 'january', janwari: 'january', farvari: 'february', farwari: 'february', aprail: 'april', julai: 'july',
    agast: 'august', satambar: 'september', aktubar: 'october', navambar: 'november', dasambar: 'december',
    ghante: 'hours', ghanta: 'hours', ghantian: 'hours', ghanteyan: 'hours', mint: 'minutes', mintan: 'minutes',
    din: 'days', dinan: 'days', hafte: 'week', hafta: 'week', haftian: 'week', hafteyan: 'week',
    'addhe ghante': '30 minutes', 'adhe ghante': '30 minutes', 'addha ghanta': '30 minutes',
    'adha ghanta': '30 minutes', vich: LATER, wich: LATER, ch: LATER, baad: LATER, bad: LATER, 'ton baad': LATER,
    'to baad': LATER, agle: 'next', agla: 'next', agli: 'next', is: 'this', ikk: '1', ik: '1', ek: '1', nu: '',
    nun: '',
  },
};

/** Lower case, without accents or nuktas, with ’ as ' and Indian digits as 0–9, so a word matches however it was typed. */
function plain(text: string): string {
  return text
    .toLowerCase()
    .replace(/’/g, "'")
    .normalize('NFD')
    .replace(/[\u0300-\u036f\u093c\u0a3c]/g, '')
    .replace(/[\u0966-\u096f]/g, (d) => String(d.charCodeAt(0) - 0x0966))
    .replace(/[\u0a66-\u0a6f]/g, (d) => String(d.charCodeAt(0) - 0x0a66));
}

const prepared = new Map<string, [string, string][]>();
/** A language's words made plain, the longest phrases first. */
function wordsOf(lang: Exclude<WhenLanguage, 'en'>): [string, string][] {
  let words = prepared.get(lang);
  if (!words) {
    words = Object.entries(WORDS[lang])
      .map(([from, to]): [string, string] => [plain(from), to])
      .sort((a, b) => b[0].split(' ').length - a[0].split(' ').length);
    prepared.set(lang, words);
  }
  return words;
}

/** Hindi's and Punjabi's words for an hour and a fraction, and for o'clock, in their script and in Latin letters. */
const FRACTIONS: Record<'hi' | 'pa', Record<'half' | 'quarter' | 'less' | 'oneHalf' | 'twoHalf' | 'oclock', string>> = {
  hi: { half: 'साढ़े saadhe sadhe sade', quarter: 'सवा sava sawa', less: 'पौने paune pone', oneHalf: 'डेढ़ dedh derh deedh', twoHalf: 'ढाई dhai dhaai', oclock: 'बजे baje bje bajey' },
  pa: { half: 'ਸਾਢੇ saadhe sadhe sade', quarter: 'ਸਵਾ sava sawa', less: 'ਪੌਣੇ paune pone', oneHalf: 'ਡੇਢ dedh derh', twoHalf: 'ਢਾਈ dhai dhaai', oclock: 'ਵਜੇ vaje waje baje vajey' },
};

/** Any of the words, as a whole word, in a regular expression. */
const anyOf = (words: string) => `(?<!\\p{L})(?:${plain(words).split(' ').join('|')})(?![\\p{L}\\p{M}])`;

/**
 * An hour said with a fraction before it, in Hindi and Punjabi: साढ़े 9 is 9:30, सवा 9 is 9:15, पौने 9 is 8:45. Each is
 * marked ~, an hour on the clock's face (below).
 */
function fraction(text: string, lang: 'hi' | 'pa'): string {
  const w = FRACTIONS[lang];
  return text
    .replace(new RegExp(`${anyOf(w.half)}\\s*(\\d{1,2})`, 'gu'), '$1:30~')
    .replace(new RegExp(`${anyOf(w.quarter)}\\s*(\\d{1,2})`, 'gu'), '$1:15~')
    .replace(new RegExp(`${anyOf(w.less)}\\s*(\\d{1,2})`, 'gu'), (_, h: string) => `${Number(h) - 1 || 12}:45~`)
    .replace(new RegExp(`${anyOf(w.oneHalf)}\\s*${anyOf(w.oclock)}`, 'gu'), '1:30~')
    .replace(new RegExp(`${anyOf(w.twoHalf)}\\s*${anyOf(w.oclock)}`, 'gu'), '2:30~')
    .replace(new RegExp(`(\\d{1,2})(?::(\\d{2}))?~?\\s*${anyOf(w.oclock)}`, 'gu'), (_, h: string, m?: string) => `${h}:${m ?? '00'}~`);
}

/** The words typed, in the English the reading below knows. */
export function inEnglish(input: string, lang: WhenLanguage = 'en'): string {
  let text = plain(input).replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  if (lang === 'en') return text;
  if (lang === 'fr') {
    text = text.replace(/\b(\d{1,2})er\b/g, '$1');
    // "9 h", "14h30", "15 heures": a clock, but not "dans 2 h", a span.
    if (!text.startsWith('dans ')) text = text.replace(/(\d{1,2})\s*h(?:eures?)?\s*(\d{2})?(?![\p{L}\d])/gu, (_, h: string, m?: string) => `${h}:${m ?? '00'}~`);
  }
  if (lang === 'hi' || lang === 'pa') text = fraction(text, lang);
  const words = wordsOf(lang);
  let padded = ` ${text} `;
  for (const [from, to] of words) {
    if (!from.includes(' ')) break;
    while (padded.includes(` ${from} `)) padded = padded.replace(` ${from} `, ` ${to} `);
  }
  const single = new Map(words);
  const out: string[] = [];
  for (const word of padded.trim().split(' ')) {
    const to = single.has(word) ? single.get(word)! : word;
    if (to === NEXT_AFTER) out.splice(Math.max(out.length - 1, 0), 0, 'next');
    else if (to) out.push(to);
  }
  // "2 घंटे में" is "in 2 hours"; a span word anywhere else says nothing.
  const later = out[out.length - 1] === LATER;
  const kept = out.filter((w) => w !== LATER).join(' ');
  return later && /^\S+ (minutes|hours|days|weeks?)$/.test(kept) ? `in ${kept}` : kept;
}

const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/** The hour a day stands for when no time is given. */
const MORNING = 8;

const weekdayIn = (word: string) => WEEKDAYS.findIndex((day) => word.length >= 3 && day.startsWith(word));
const monthIn = (word: string) => MONTHS.findIndex((month) => word.length >= 3 && month.startsWith(word));

/** A clock time in the words left over: "9am", "9:30 pm", "21:00", "9.30", "noon", "midnight". */
function readClock(text: string): { hour: number; minute: number; half: boolean; dial: boolean; rest: string } | undefined {
  const named = /\b(noon|midday|midnight)\b/.exec(text);
  if (named) return { hour: named[1] === 'midnight' ? 0 : 12, minute: 0, half: true, dial: false, rest: text.replace(named[0], ' ') };
  for (const clock of text.matchAll(/(?:\bat\s+)?\b(\d{1,2})(?:[:.](\d{2}))?(~)?\s*(am|pm|a\.m\.|p\.m\.)?(?=\s|$)/g)) {
    const [, h, m, dial, half] = clock;
    // A bare number is only a time when it says am or pm, or has minutes: "12" alone could be a date.
    if (!half && m === undefined) continue;
    let hour = Number(h);
    const minute = Number(m ?? 0);
    if (minute > 59) return undefined;
    if (half) {
      if (hour < 1 || hour > 12) return undefined;
      hour = (hour % 12) + (half.startsWith('p') ? 12 : 0);
    } else if (hour > 23) return undefined;
    return { hour, minute, half: !!half, dial: !!dial, rest: text.replace(clock[0], ' ') };
  }
  return undefined;
}

const at = (base: Date, days: number, hour: number, minute: number) => {
  const d = new Date(base);
  d.setDate(d.getDate() + days);
  d.setHours(hour, minute, 0, 0);
  return d;
};

/**
 * The moment typed, or undefined when the words are not a time Dakiya understands or it has passed.
 * `dayFirst` reads 12/10 as 12 October; otherwise as December 10. `lang` is the app's language, read beside English.
 */
export function parseWhen(input: string, now = new Date(), dayFirst = true, lang: WhenLanguage = 'en'): Date | undefined {
  let text = ` ${inEnglish(input, lang)} `;
  if (!text.trim()) return undefined;

  // "in 2 hours", "in 30 minutes", "in 3 days", "in a week".
  const span = /^\s*in\s+(an?|\d+(?:\.\d+)?)\s*(minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)\s*$/.exec(text);
  if (span) {
    const amount = span[1]!.startsWith('a') ? 1 : Number(span[1]);
    const unit = span[2]!;
    const ms = unit.startsWith('m') ? 60_000 : unit.startsWith('h') ? 3_600_000 : unit.startsWith('d') ? 86_400_000 : 7 * 86_400_000;
    return amount > 0 ? new Date(now.getTime() + amount * ms) : undefined;
  }

  // Words for parts of the day name their hour.
  const parts: [RegExp, number][] = [
    [/\b(this )?morning\b/, 8],
    [/\b(this )?afternoon\b/, 13],
    [/\b(this )?evening\b/, 18],
    [/\btonight\b/, 20],
    [/\bnight\b/, 20],
  ];
  let partHour: number | undefined;
  for (const [pattern, hour] of parts) {
    if (pattern.test(text)) {
      partHour = hour;
      text = text.replace(pattern, ' ');
    }
  }
  const clock = readClock(text);
  if (clock) text = clock.rest;
  let hour = clock?.hour ?? partHour;
  const minute = clock?.minute ?? 0;
  // A clock with no am or pm is read by the part of the day said with it: "evening 7:00" is 19:00, "night 2:00" the
  // small hours after that day, as "शाम 7 बजे" and "रात 2 बजे" are said.
  let after = 0;
  if (clock && !clock.half && partHour !== undefined && hour !== undefined) {
    if (partHour === 20 && (hour < 6 || hour === 12)) {
      hour %= 12;
      after = 1;
    } else if (partHour >= 13 && hour < 12) hour += 12;
  }
  // An hour on the clock's face ("3 बजे", "sava 3 baje", "9 h") with no part of the day is read as people mean it: 1 to
  // 6 the afternoon, 12 noon, and 7 to 11 the morning on a day named, or else whichever of the two comes round next.
  let either = false;
  if (clock?.dial && partHour === undefined && hour !== undefined && hour >= 1 && hour <= 11) {
    if (hour <= 6) hour += 12;
    else either = true;
  }
  const words = text.trim().split(' ').filter((w) => w && w !== 'at' && w !== 'on' && w !== 'the');

  let day: Date | undefined;
  const today = at(now, 0, 0, 0);
  const rest = words.join(' ');
  if (rest === '' || rest === 'today') {
    if (hour === undefined) return undefined;
    day = today;
    if (either && at(today, 0, hour, minute) <= now && at(today, 0, hour + 12, minute) > now) hour += 12;
    // A time alone that has passed today means tomorrow, as people mean "9am" at night.
    if (rest === '' && at(today, after, hour, minute) <= now) day = at(today, 1, 0, 0);
  } else if (rest === 'tomorrow' || rest === 'tmrw' || rest === 'tmr') {
    day = at(today, 1, 0, 0);
  } else if (rest === 'day after tomorrow') {
    day = at(today, 2, 0, 0);
  } else if (rest === 'next week') {
    day = at(today, (8 - today.getDay()) % 7 || 7, 0, 0);
  } else if (rest === 'weekend' || rest === 'this weekend' || rest === 'next weekend') {
    const ahead = (6 - today.getDay() + 7) % 7 || 7;
    day = at(today, ahead + (rest === 'next weekend' ? 7 : 0), 0, 0);
  } else if (/^(next |this )?[a-z]+$/.test(rest) && weekdayIn(rest.replace(/^(next|this) /, '')) >= 0) {
    // "friday" is the coming one; "next friday" the one a week after that when today is before Friday, as most people mean it.
    const target = weekdayIn(rest.replace(/^(next|this) /, ''));
    let ahead = (target - today.getDay() + 7) % 7;
    if (ahead === 0) ahead = 7;
    if (rest.startsWith('next ') && ahead < 7 && target > today.getDay()) ahead += 7;
    day = at(today, ahead, 0, 0);
  } else {
    day = readDate(words, today, dayFirst);
  }
  if (!day) return undefined;
  const when = at(day, after, hour ?? MORNING, hour === undefined ? 0 : minute);
  return when > now ? when : undefined;
}

/** A calendar date in the words: "oct 12", "12 october", "2026-10-12", "12/10", with an optional year. */
function readDate(words: string[], today: Date, dayFirst: boolean): Date | undefined {
  const text = words.join(' ');
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (iso) return checked(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  const numeric = /^(\d{1,2})[/.](\d{1,2})(?:[/.](\d{2,4}))?$/.exec(text);
  if (numeric) {
    const [a, b] = [Number(numeric[1]), Number(numeric[2])];
    const [dayOf, monthOf] = dayFirst ? [a, b] : [b, a];
    return withYear(numeric[3], monthOf - 1, dayOf, today);
  }
  // Month names, either way round: "oct 12", "12 oct", "october 12th 2027".
  let month = -1;
  let dayOf: number | undefined;
  let year: string | undefined;
  for (const word of words) {
    const number = /^(\d{1,4})(st|nd|rd|th)?$/.exec(word);
    if (number && number[1]!.length === 4) year = number[1];
    else if (number) dayOf = Number(number[1]);
    else if (monthIn(word) >= 0 && month < 0) month = monthIn(word);
    else return undefined;
  }
  if (month < 0 || dayOf === undefined) return undefined;
  return withYear(year, month, dayOf, today);
}

/** The date in the given year, or with no year the next time that date comes round. */
function withYear(year: string | undefined, month: number, day: number, today: Date): Date | undefined {
  if (year) return checked(year.length === 2 ? 2000 + Number(year) : Number(year), month, day);
  const thisYear = checked(today.getFullYear(), month, day);
  if (!thisYear) return undefined;
  return thisYear < today ? checked(today.getFullYear() + 1, month, day) : thisYear;
}

/** The date, or undefined when it does not exist (31 February). */
function checked(year: number, month: number, day: number): Date | undefined {
  const date = new Date(year, month, day);
  return date.getFullYear() === year && date.getMonth() === month && date.getDate() === day ? date : undefined;
}
