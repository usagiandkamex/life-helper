export function voiceChoiceIndex(text: string, choices: string[]): number {
  const exact = (value: string) => value.normalize('NFKC').toLowerCase().trim()
  const normalized = (value: string) => exact(value).replace(/[\s\p{P}\p{S}]/gu, '')
  const findUnique = (matches: number[]) => matches.length === 1 ? matches[0] : -1
  const exactMatches = choices.flatMap((choice, index) => exact(choice) === exact(text) ? [index] : [])
  if (exactMatches.length) return findUnique(exactMatches)
  const loose = normalized(text)
  const matches = choices.flatMap((choice, index) => normalized(choice) === loose ? [index] : [])
  if (matches.length) return findUnique(matches)
  const ordinal = loose.match(/^([1-9一二三四五六七八九])番(?:目)?$/)
  const number = ordinal ? ('一二三四五六七八九'.indexOf(ordinal[1]) + 1 || Number(ordinal[1])) : 0
  return number > 0 && number <= choices.length ? number - 1 : -1
}
