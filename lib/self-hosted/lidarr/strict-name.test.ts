import { describe, expect, it } from 'vitest'
import { isSameNameStrictly } from './strict-name'

describe('isSameNameStrictly', () => {
  it.each([
    ['Beyoncé', 'Beyonce'],
    ['Björk', 'bjork'],
    ['Ελπίδα', 'Ελπιδα'],
    ['Йорш', 'Иорш'],
  ])('ignores accents on Latin, Greek and Cyrillic letters: %s and %s', (first, second) => {
    expect(isSameNameStrictly(first, second)).toBe(true)
  })

  it.each([
    ['がらくた', 'からくた'],
    ['パンダ', 'ハンダ'],
    ['कमल', 'कामल'],
  ])('keeps marks that make a different letter in other scripts: %s and %s', (first, second) => {
    expect(isSameNameStrictly(first, second)).toBe(false)
  })

  it('treats a composed and a decomposed form of the same Japanese name as the same', () => {
    expect(isSameNameStrictly('がらくた'.normalize('NFC'), 'がらくた'.normalize('NFD'))).toBe(true)
  })
})
