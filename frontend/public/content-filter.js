/* Client-side content filter for the Supabase mode (no server in that mode,
   so the check has to run in the browser before the message is broadcast).
   Same rules as websocket/content-filter.ts: a message that trips a rule is
   refused and never sent. It is a safety net, not a moderation system. */
(function () {
  var PROFANITY = [
    'fuck', 'fucking', 'motherfucker', 'shit', 'bullshit', 'bitch', 'bastard',
    'asshole', 'dickhead', 'cunt', 'slut', 'whore', 'nigger', 'nigga',
    'retard', 'faggot', 'kike', 'spic', 'chink',
    'كسم', 'كسمك', 'كسمه', 'كسمها', 'كسمهم', 'خرا', 'خول', 'حقير', 'وسخ'
  ];

  var SEXUAL = [
    'sex', 'sexting', 'porn', 'porno', 'nude', 'nudes', 'naked', 'horny',
    'blowjob', 'handjob', 'anal', 'orgasm', 'orgy', 'cum', 'cumming', 'penis',
    'vagina', 'pussy', 'tits', 'boobs', 'nipples', 'masturbate',
    'masturbation', 'onlyfans', 'camsex', 'erotic', 'fetish', 'dildo',
    'condom', 'hookup',
    'سكس', 'جنس', 'جنسي', 'عرص', 'شرموط', 'شرموطة', 'قحبة', 'نيك', 'نياك',
    'طيز', 'طيزك', 'كس', 'كسك', 'كسها', 'كس ام', 'كس امك', 'زب', 'زبك', 'زبي', 'زبه',
    'بزاز', 'عاهرة', 'لواط', 'سحاق', 'شهواني'
  ];

  var MINOR = [
    'minor', 'child', 'children', 'kid', 'kids', 'teen', 'teens', 'teenager',
    'underage', 'preteen', 'loli', 'lolita', 'schoolgirl', 'schoolboy',
    'little girl', 'little boy',
    'طفل', 'طفلة', 'اطفال', 'قاصر', 'قاصرة', 'تحت السن', 'مراهق', 'مراهقة',
    'بنت صغيرة', 'ولد صغير', 'عيل صغير'
  ];

  var MESSAGES = {
    minor_safety: 'الرسالة اترفضت: ممنوع أي محتوى جنسي بيخص أطفال أو قاصرين.',
    sexual_content: 'الرسالة اترفضت: ممنوع المحتوى الجنسي هنا.',
    profanity: 'الرسالة اترفضت: خلي الكلام محترم، ممنوع السباب.'
  };

  /* Lowercase, undo the cheap obfuscations, fold Arabic letter variants and
     drop diacritics, then reduce to space-separated words. */
  function normalize(raw) {
    var text = String(raw == null ? '' : raw).toLowerCase();
    text = text
      .replace(/[0]/g, 'o')
      .replace(/[1!|]/g, 'i')
      .replace(/[3]/g, 'e')
      .replace(/[4@]/g, 'a')
      .replace(/[5$]/g, 's')
      .replace(/[7]/g, 't');
    text = text
      .replace(/[\u064B-\u0652\u0670\u0640]/g, '') /* diacritics + tatweel */
      .replace(/[\u0623\u0625\u0622\u0671]/g, '\u0627')
      .replace(/\u0649/g, '\u064A')
      .replace(/\u0629/g, '\u0647')
      .replace(/\u0624/g, '\u0648')
      .replace(/\u0626/g, '\u064A');
    text = text.replace(/[^\p{L}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
    return ' ' + text + ' ';
  }

  function hits(padded, words) {
    for (var i = 0; i < words.length; i++) {
      var w = normalize(words[i]);
      if (padded.indexOf(w) !== -1) return words[i];
    }
    return null;
  }

  function checkMessage(raw) {
    var text = normalize(raw);
    var sexual = hits(text, SEXUAL);
    var minor = hits(text, MINOR);
    /* Minors are refused outright, not only in combination: this is 18+. */
    if (minor) return { allowed: false, reason: 'minor_safety', matched: minor, message: MESSAGES.minor_safety };
    var profanity = hits(text, PROFANITY);
    if (profanity) return { allowed: false, reason: 'profanity', matched: profanity, message: MESSAGES.profanity };
    if (sexual) return { allowed: false, reason: 'sexual_content', matched: sexual, message: MESSAGES.sexual_content };
    return { allowed: true };
  }

  window.RCFilter = { checkMessage: checkMessage, normalize: normalize };
})();
