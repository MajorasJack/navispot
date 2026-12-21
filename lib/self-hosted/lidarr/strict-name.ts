const COMBINING_MARKS = /\p{M}/gu
const PUNCTUATION = /\p{P}/gu

/**
 * Reduces a name for a strict comparison: case-folded, accents and other combining marks removed,
 * punctuation dropped and whitespace collapsed. Nothing else is removed, so "The Prodigy" and "Prodigy"
 * stay different.
 */
export const strictName = (name: string): string =>
  name
    .normalize('NFKD')
    .replace(COMBINING_MARKS, '')
    .replace(PUNCTUATION, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()

/** Tells whether two names are the same under `strictName`. An empty name never matches. */
export const isSameNameStrictly = (first: string, second: string): boolean =>
  strictName(first) !== '' && strictName(first) === strictName(second)
