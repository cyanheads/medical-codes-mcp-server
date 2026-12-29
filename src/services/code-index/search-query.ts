/**
 * @fileoverview Caller text, FTS5 phrases and literal substring patterns.
 * @module services/code-index/search-query
 */

/**
 * The first distinct terms whose words total at most a thousand apply, and the rest are
 * reported. The full-text index looks up every word, and it reads `2.5` as two.
 */
export const MAX_QUERY_TERMS = 1_000;

function straighten(value: string): string {
  return value.replace(/[‘’ʼ]/gu, "'");
}

/** NUL, FTS operators and other separators split terms. Keep numeric commas. */
export function tokenizeQuery(text: string): string[] {
  const tokens = new Set(
    straighten(text.toLowerCase())
      .split(/(?<!\d),|,(?!\d)|[^\p{L}\p{M}\p{N}'%,.]+/u)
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
  if (/^\p{L}{4,}s$/u.test(token))
    return { kind: 'possessive', text: `${token.slice(0, -1)}'s` } as const;
  return;
}

/** An exact possessive phrase avoids matching "shoulder, subsequent" for "shoulders". */
export function toFtsMatch(tokens: readonly string[], column?: 'long_desc'): string | null {
  if (tokens.length === 0) return null;
  const filter = column ? `${column} : ` : '';
  return tokens
    .map((token) => {
      const literal = `${filter}"${token}"*`;
      const alt = variant(token);
      return alt
        ? `(${literal} OR ${filter}"${alt.text}"${alt.kind === 'possessive' ? '' : '*'})`
        : literal;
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
