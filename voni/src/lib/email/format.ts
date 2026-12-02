/**
 * Deterministic grouping for the `/email` console, so the server render and the
 * client render print the same digits.
 *
 * One formatter for the whole console: a card with its own `toLocaleString` is
 * how two panels start disagreeing about the same number. Pure and
 * dependency-free, because the cards that read it are client components.
 */

const COUNT_FORMAT = new Intl.NumberFormat("en-US");

export function formatCount(value: number): string {
  return COUNT_FORMAT.format(value);
}
