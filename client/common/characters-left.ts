/** "120 characters left" once a text is within a tenth of its limit; null before that. */
export function charactersLeft(length: number, max: number): string | null {
  const left = max - length;
  if (left >= max / 10) return null;
  return `${left} ${left === 1 ? "character" : "characters"} left`;
}
