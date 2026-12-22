const MARKS_ON_ACCENTED_SCRIPTS = /([\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{M}+/gu
const PUNCTUATION = /\p{P}/gu

/**
 * Reduces a name for a strict comparison: case-folded, accents removed from Latin, Greek and Cyrillic
 * letters, punctuation dropped and whitespace collapsed. Marks on letters of other scripts, such as
 * Japanese dakuten or Indic vowel signs, make a different letter, so they are kept and the text is
 * compared NFKC-normalised. Nothing else is removed, so "The Prodigy" and "Prodigy" stay different.
 */
export const strictName = (name: string): string =>
  name
    .normalize('NFKD')
    .replace(MARKS_ON_ACCENTED_SCRIPTS, '$1')
    .normalize('NFKC')
    .replace(PUNCTUATION, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()

/** Tells whether two names are the same under `strictName`. An empty name never matches. */
export const isSameNameStrictly = (first: string, second: string): boolean =>
  strictName(first) !== '' && strictName(first) === strictName(second)
