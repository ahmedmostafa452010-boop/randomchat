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
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hits(text: string, words: string[]): string | undefined {
  for (const word of words) {
    const pattern = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (pattern.test(text)) return word;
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
