/**
 * Basic outgoing-message filter.
 *
 * Deliberately simple and conservative: a message that trips a rule is refused
 * and never delivered. It is a safety net, not a complete moderation system;
 * the report and block paths exist because a word list never catches everything.
 */

export type FilterReason = 'profanity' | 'sexual_content' | 'minor_safety';

export interface FilterResult {
  allowed: boolean;
  reason?: FilterReason;
  matched?: string;
}

const PROFANITY = [
  'fuck',
  'fucking',
  'motherfucker',
  'shit',
  'bullshit',
  'bitch',
  'bastard',
  'asshole',
  'dickhead',
  'cunt',
  'slut',
  'whore',
  'nigger',
  'nigga',
  'retard',
  'faggot',
  'kike',
  'spic',
  'chink',
  // Egyptian Arabic, the language most sessions are actually in.
  'كسم',
  'كسمك',
  'كسمه',
  'كسمها',
  'كسمهم',
  'خرا',
  'خول',
  'حقير',
  'وسخ',
];

const SEXUAL = [
  'sex',
  'sexting',
  'porn',
  'porno',
  'nude',
  'nudes',
  'naked',
  'horny',
  'blowjob',
  'handjob',
  'anal',
  'orgasm',
  'orgy',
  'cum',
  'cumming',
  'penis',
  'vagina',
  'pussy',
  'tits',
  'boobs',
  'nipples',
  'masturbate',
  'masturbation',
  'onlyfans',
  'camsex',
  'erotic',
  'fetish',
  'dildo',
  'condom',
  'hookup',
  'سكس',
  'جنس',
  'جنسي',
  'عرص',
  'شرموط',
  'شرموطة',
  'قحبة',
  'نيك',
  'نياك',
  'طيز',
  'طيزك',
  'كس',
  'كسك',
  'كسها',
  'كس ام',
  'كس امك',
  'زب',
  'زبك',
  'زبي',
  'زبه',
  'بزاز',
  'عاهرة',
  'لواط',
  'سحاق',
  'شهواني',
];

const MINOR = [
  'minor',
  'child',
  'children',
  'kid',
  'kids',
  'teen',
  'teens',
  'teenager',
  'underage',
  'preteen',
  'loli',
  'lolita',
  'schoolgirl',
  'schoolboy',
  'little girl',
  'little boy',
  'طفل',
  'طفلة',
  'اطفال',
  'قاصر',
  'قاصرة',
  'تحت السن',
  'مراهق',
  'مراهقة',
  'بنت صغيرة',
  'ولد صغير',
  'عيل صغير',
];

/** Collapses the cheap obfuscations people actually use. */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[0]/g, 'o')
    .replace(/[1!|]/g, 'i')
    .replace(/[3]/g, 'e')
    .replace(/[4@]/g, 'a')
    .replace(/[5$]/g, 's')
    .replace(/[7]/g, 't')
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/\u0624/g, '\u0648')
    .replace(/\u0626/g, '\u064A')
    .replace(/[^\p{L}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Whole-word match on a space-padded normalized string (works for Arabic too). */
function hits(text: string, words: string[]): string | undefined {
  const padded = ` ${text} `;
  for (const word of words) {
    if (padded.includes(` ${normalize(word)} `)) return word;
  }
  return undefined;
}

export function checkMessage(raw: string): FilterResult {
  const text = normalize(raw);

  const sexual = hits(text, SEXUAL);
  const minor = hits(text, MINOR);
  // Minors are refused outright, not only in combination: this is an 18+ space.
  if (minor) {
    return { allowed: false, reason: 'minor_safety', matched: sexual ? `${sexual}+${minor}` : minor };
  }

  const profanity = hits(text, PROFANITY);
  if (profanity) return { allowed: false, reason: 'profanity', matched: profanity };

  if (sexual) return { allowed: false, reason: 'sexual_content', matched: sexual };

  return { allowed: true };
}

/** Text shown to the sender; intentionally does not echo the matched word. */
export function filterMessage(reason: FilterReason): string {
  switch (reason) {
    case 'minor_safety':
      return 'That message was refused: sexual content involving minors is never allowed.';
    case 'sexual_content':
      return 'That message was refused: sexual content is not allowed here.';
    default:
      return 'That message was refused: keep it respectful, no abuse or slurs.';
  }
}
