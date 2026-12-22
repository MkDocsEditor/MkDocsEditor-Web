/**
 * The wait before another attempt, a random part of the last half shorter: the browsers that lost
 * the server at the same moment do not all come back at the same moment.
 */
export function withJitter(delayMs: number): number {
  return delayMs * (1 - Math.random() / 2)
}
