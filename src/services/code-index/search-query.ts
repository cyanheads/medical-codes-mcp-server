/**
 * @fileoverview Caller text, FTS5 phrases and literal substring patterns.
 * @module services/code-index/search-query
 */

/**
 * The first distinct terms whose words total at most a thousand apply, and the rest are
 * reported. The full-text index looks up every word, and it reads `2.5` as two.
 */
export const MAX_QUERY_TERMS = 1_000;

/**
 * Bare eponym stems verified against the FY2027 / January 2027 bundled index (`codes`
 * and `cm_terms`), where each stem appears in at least one row without `'s` (including
 * trailing-apostrophe forms such as `Graves'` and `Colles'`). Generic English words
 * whose `stem + 's'` is an ordinary plural are excluded, keeping only verified bare
 * eponyms with zero plural collisions in the bundled corpus (including `down`, `lyme`,
 * `turner`, `baker`, `fisher`, `miller`, `salter`, `smith`, `usher`, and `weaver`).
 * Recheck on index refresh.
 */
const BARE_EPONYM_STEMS: ReadonlySet<string> = new Set([
  'aarskog',
  'achilles',
  'adams',
  'addison',
  'aicardi',
  'alagille',
  'albers',
  'albright',
  'aldren',
  'aldrich',
  'alexander',
  'allen',
  'alpers',
  'alport',
  'andersen',
  'anderson',
  'angelman',
  'apert',
  'argyll',
  'arnold',
  'arthus',
  'asadollahi',
  'axenfeld',
  'baker',
  'balo',
  'bamberger',
  'bardet',
  'barraquer',
  'barre',
  'barrett',
  'barth',
  'batten',
  'battey',
  'beck',
  'becker',
  'beckwith',
  'bence',
  'benedikt',
  'bensaude',
  'berardinelli',
  'bernard',
  'biedl',
  'bielschowsky',
  'biermer',
  'bing',
  'blackfan',
  'blau',
  'blount',
  'bogaert',
  'botallo',
  'bouveret',
  'brailsford',
  'braxton',
  'brill',
  'browne',
  'brugada',
  'bruton',
  'buchanan',
  'budd',
  'burkitt',
  'buzzi',
  'camurati',
  'canavan',
  'castleman',
  'chagas',
  'charcot',
  'chauffard',
  'chediak',
  'cheyne',
  'chiari',
  'christmas',
  'churg',
  'civatte',
  'claude',
  'coats',
  'cockayne',
  'colles',
  'collins',
  'cori',
  'corti',
  'cowden',
  'creutzfeldt',
  'creveld',
  'crigler',
  'crosti',
  'cruchet',
  'dana',
  'dandy',
  'danlos',
  'danon',
  'darier',
  'debre',
  'dejerine',
  'denny',
  'dercum',
  'devic',
  'diaz',
  'dieker',
  'dietz',
  'dieulafoy',
  'dimitri',
  'down',
  'drager',
  'dravet',
  'dreifuss',
  'dubin',
  'dubowitz',
  'duchenne',
  'dupuytren',
  'durand',
  'eales',
  'eaton',
  'economo',
  'edwards',
  'ehlers',
  'ellis',
  'ellison',
  'emery',
  'engelmann',
  'epstein',
  'eulenburg',
  'evans',
  'fabry',
  'fallot',
  'fanconi',
  'favre',
  'fazio',
  'feil',
  'fisher',
  'fleischer',
  'fleming',
  'foley',
  'fontan',
  'forbes',
  'fordyce',
  'forestier',
  'fournier',
  'foville',
  'franceschetti',
  'franklin',
  'fraumeni',
  'freiberg',
  'friderichsen',
  'friedreich',
  'fuchs',
  'ganong',
  'ganz',
  'gastaut',
  'gaucher',
  'gerstmann',
  'gianotti',
  'gierke',
  'gilbert',
  'glanzmann',
  'gleason',
  'goldberg',
  'goldenhar',
  'goutieres',
  'grasbeck',
  'graves',
  'gravlee',
  'grover',
  'gruber',
  'gubler',
  'guillain',
  'haas',
  'habermann',
  'hageman',
  'haglund',
  'hailey',
  'hallervorden',
  'hamman',
  'harris',
  'hebra',
  'hedinger',
  'heerfordt',
  'hegglin',
  'heinz',
  'heller',
  'henoch',
  'herlitz',
  'hermansky',
  'hickman',
  'higashi',
  'highmore',
  'hippel',
  'hirschorn',
  'hodgkin',
  'hoffman',
  'holt',
  'hopkins',
  'horner',
  'huet',
  'hurler',
  'hurst',
  'imerslund',
  'isaacs',
  'iselin',
  'jaccoud',
  'jadassohn',
  'jakob',
  'james',
  'jampel',
  'jansky',
  'jeghers',
  'johnson',
  'jones',
  'kaschin',
  'kawasaki',
  'kayser',
  'kearns',
  'kelly',
  'kennedy',
  'kienbock',
  'kimmelstiel',
  'kleefstra',
  'kleffner',
  'kleine',
  'klinefelter',
  'klippel',
  'kock',
  'kohler',
  'koyanagi',
  'kozhevnikof',
  'krabbe',
  'kruse',
  'kufs',
  'kugelberg',
  'kupffer',
  'kuroki',
  'kyrle',
  'lafora',
  'lambert',
  'lamy',
  'landau',
  'lange',
  'langerhans',
  'laron',
  'larsen',
  'lassueur',
  'launois',
  'laurence',
  'lawrence',
  'ledderhose',
  'legg',
  'leiden',
  'lemli',
  'lennox',
  'lequesne',
  'lesch',
  'leser',
  'letterer',
  'leventhal',
  'levin',
  'levine',
  'levy',
  'lewy',
  'libman',
  'lightwood',
  'lindau',
  'loeys',
  'londe',
  'lorain',
  'lown',
  'luschka',
  'lyell',
  'lyme',
  'lynch',
  'magendie',
  'magenis',
  'majeed',
  'mallory',
  'mantoux',
  'marchiafava',
  'marfan',
  'marie',
  'maroteaux',
  'mauclaire',
  'maxwell',
  'mcardle',
  'mccune',
  'mcdermid',
  'meckel',
  'melkersson',
  'menkes',
  'merkel',
  'merzbacher',
  'micheli',
  'mikity',
  'mikulicz',
  'millard',
  'miller',
  'minkowski',
  'miyoshi',
  'mobitz',
  'moebius',
  'mollaret',
  'morgagni',
  'morquio',
  'mucha',
  'muckle',
  'myhre',
  'najjar',
  'nicolas',
  'niemann',
  'niikawa',
  'nissen',
  'noonan',
  'nuck',
  'nyhan',
  'oddi',
  'ogilvie',
  'olszewski',
  'opitz',
  'oppenheim',
  'oram',
  'osgood',
  'osler',
  'panner',
  'papanicolaou',
  'parkinson',
  'parsonage',
  'pasini',
  'patau',
  'paterson',
  'pelger',
  'pelizaeus',
  'pellegrini',
  'pellizzari',
  'perthes',
  'peutz',
  'phelan',
  'piccardi',
  'pierini',
  'pierson',
  'plummer',
  'poland',
  'pompe',
  'prader',
  'prinzmetal',
  'prower',
  'pudlak',
  'putnam',
  'quervain',
  'queyrat',
  'rauch',
  'recklinghausen',
  'refsum',
  'reifenstein',
  'rendu',
  'richardson',
  'richter',
  'riedel',
  'rieger',
  'riley',
  'robertson',
  'robinow',
  'rosenmuller',
  'rosenthal',
  'roussy',
  'rubinstein',
  'russell',
  'ruvalcaba',
  'sachs',
  'sacks',
  'salter',
  'sandhoff',
  'sanfilippo',
  'sayre',
  'scheie',
  'scheinker',
  'scherer',
  'schilder',
  'schlatter',
  'schonberg',
  'schonlein',
  'schuller',
  'schultz',
  'schwalbe',
  'schwartz',
  'schweninger',
  'seckel',
  'senear',
  'sequard',
  'sezary',
  'shiga',
  'shirodkar',
  'shwachman',
  'siep',
  'silverman',
  'simmonds',
  'simons',
  'sinding',
  'siwe',
  'sjogren',
  'smith',
  'sneddon',
  'sotos',
  'sottas',
  'soulier',
  'spatz',
  'spielmeyer',
  'steele',
  'stein',
  'steinert',
  'sternberg',
  'stevens',
  'stieda',
  'stokes',
  'strauss',
  'straussler',
  'stryker',
  'stuart',
  'sturge',
  'swyer',
  'sylvius',
  'takahara',
  'takayasu',
  'tarlov',
  'tauri',
  'taussig',
  'taybi',
  'thomsen',
  'tietze',
  'toni',
  'tourette',
  'treacher',
  'trelat',
  'trenaunay',
  'turner',
  'usher',
  'vater',
  'vinson',
  'vogt',
  'waldenstrom',
  'wallenberg',
  'waterhouse',
  'watson',
  'weaver',
  'weber',
  'weiss',
  'welander',
  'wells',
  'werdnig',
  'werner',
  'wiedemann',
  'wilkinson',
  'willebrand',
  'willi',
  'williams',
  'wilson',
  'wiskott',
  'wolff',
  'zellweger',
  'ziehen',
  'zinsser',
  'zollinger',
]);

function straighten(value: string): string {
  return value.replace(/[‘’ʼ]/gu, "'");
}

/**
 * Strip trailing periods and apostrophes and leading non-decimal periods in a single
 * linear pass so sentence-ending dots (`500mg.`, `covid19.`) and plural possessives
 * (`farmers'`, `farmers'.`, `farmers.'`, `workers'`) do not block variants while
 * decimals (`.5`, `.5mg`, `2.5`), internal dots (`e11.9`, `u.s`), leading apostrophes
 * (`'n`), and internal apostrophes (`alzheimer's`) stay intact.
 */
function trimEdges(token: string): string {
  let end = token.length;
  while (end > 0) {
    const code = token.charCodeAt(end - 1);
    if (code !== 46 && code !== 39) break;
    end--;
  }
  let start = 0;
  while (start < end && token.charCodeAt(start) === 46) start++;
  if (start > 0 && start < end) {
    const code = token.charCodeAt(start);
    if (code >= 48 && code <= 57) start--;
  }
  return start === 0 && end === token.length ? token : token.slice(start, end);
}

function bareEponym(stem: string): string | undefined {
  if (BARE_EPONYM_STEMS.has(stem)) return stem;
  let ascii = true;
  for (let i = 0; i < stem.length; i++) {
    if (stem.charCodeAt(i) > 0x7f) {
      ascii = false;
      break;
    }
  }
  if (ascii) return undefined;
  const folded = stem.normalize('NFD').replace(/\p{Mn}+/gu, '');
  return BARE_EPONYM_STEMS.has(folded) ? folded : undefined;
}

/** NUL, FTS operators and other separators split terms. Keep numeric commas. */
export function tokenizeQuery(text: string): string[] {
  const tokens = new Set(
    straighten(text.toLowerCase())
      .split(/(?<!\d),|,(?!\d)|[^\p{L}\p{M}\p{N}'%,.]+/u)
      .map(trimEdges)
      .filter((t) => /[\p{L}\p{N}]/u.test(t)),
  );
  if (tokens.size > 1) tokens.delete('the');
  return [...tokens];
}

/** The joined spelling remains searchable even when an alternate spelling exists. */
export function variant(token: string) {
  const strength = /^((?:\d[\d,]*)?\.\d+|\d[\d,]*)([a-zµμ]+)$/u.exec(token);
  if (strength) return { kind: 'strength', text: `${strength[1]} ${strength[2]}` } as const;
  const numbered = /^(\p{L}+)(\d+)$/u.exec(token);
  if (numbered) return { kind: 'numbered', text: `${numbered[1]}-${numbered[2]}` } as const;
  if (token.endsWith("'s")) {
    const bare = bareEponym(token.slice(0, -2));
    if (bare) return { kind: 'eponym', text: bare } as const;
    return;
  }
  if (token.endsWith('s') && /^(?:\p{L}\p{M}*){4,}$/u.test(token.slice(0, -1))) {
    const stem = token.slice(0, -1);
    const bare = bareEponym(stem);
    return bare
      ? ({ kind: 'possessive', text: `${stem}'s`, bare } as const)
      : ({ kind: 'possessive', text: `${stem}'s` } as const);
  }
  return;
}

/**
 * Exact possessive phrases avoid matching "shoulder, subsequent" for "shoulders" or
 * "shoulder's" and "patient surviving" for "patient's". Bare eponym stems also match
 * whole words only so short stems never prefix-match unrelated words.
 */
export function toFtsMatch(tokens: readonly string[], column?: 'long_desc'): string | null {
  if (tokens.length === 0) return null;
  const filter = column ? `${column} : ` : '';
  return tokens
    .map((token) => {
      const literal = `${filter}"${token}"${token.endsWith("'s") ? '' : '*'}`;
      const alt = variant(token);
      if (!alt) return literal;
      if (alt.kind === 'possessive') {
        const bare = alt.bare ? ` OR ${filter}"${alt.bare}"` : '';
        return `(${literal} OR ${filter}"${alt.text}"${bare})`;
      }
      if (alt.kind === 'eponym') {
        return `(${literal} OR ${filter}"${alt.text}")`;
      }
      return `(${literal} OR ${filter}"${alt.text}"*)`;
    })
    .join(' AND ');
}

/** Escape the LIKE metacharacters and its escape character. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/** Both drivers reject LIKE and GLOB patterns over this size, far larger than any stored text. */
export const MAX_PATTERN_BYTES = 50_000;

/** A contains pattern for LIKE, or null when it is too long for the drivers to run. */
export function likeSubstring(value: string): string | null {
  const pattern = `%${escapeLike(value)}%`;
  return Buffer.byteLength(pattern) > MAX_PATTERN_BYTES ? null : pattern;
}

/** RxNorm separates ingredients with " / " but joins units like MG/ML. */
export function drugNamePatterns(value: string): string[] {
  if (value.includes('\u0000')) return [];
  const normalized = straighten(value).replace(/[®™℠]/gu, '').trim().replace(/\s+/gu, ' ');
  if (!normalized) return [];
  const joined = normalized.replace(/ ?\/ ?/gu, '/');
  const names = new Set([value, normalized, joined]);
  return [...names].map(likeSubstring).filter((pattern) => pattern !== null);
}
