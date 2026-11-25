/**
 * Token estimation. Every number lean-context reports is an estimate from a `TokenCounter`;
 * it is not the model's tokenizer and must never be presented as billing.
 */
export interface TokenCounter {
  /** A short name for the method, printed next to every statistic. */
  readonly method: string;
  count(text: string): number;
}

const SEGMENT = /[A-Z]?[a-z]+|[A-Z]+(?![a-z])|[0-9]+|[ \t]+|\r?\n|[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]+|[^\x00-\x7f]/g;

/**
 * A segment-based approximation of a byte-pair tokenizer on source code (method "heuristic-v1"):
 * - a word piece (camelCase and PascalCase are split, as BPE vocabularies usually split them) costs ceil(length / 6);
 * - a digit run costs ceil(length / 3);
 * - a single space is free (BPE merges it into the next word), a longer run of blanks costs ceil(length / 4);
 * - a newline costs 1, a run of ASCII punctuation ceil(length / 2), any other non-ASCII character 1.
 * Measured on this repository and its benchmark fixture it gives 2.7 to 3.5 characters per token (TypeScript 2.9,
 * Python 3.0, Markdown 3.5), so it probably over-counts relative to Claude's tokenizer; it has not been calibrated
 * against it. Baseline and returned text are measured with the same counter, so the saving ratio is far less
 * sensitive to the estimate than the absolute numbers are.
 */
export class HeuristicTokenCounter implements TokenCounter {
  readonly method = 'heuristic-v1';

  count(text: string): number {
    let tokens = 0;
    SEGMENT.lastIndex = 0;
    for (let match = SEGMENT.exec(text); match !== null; match = SEGMENT.exec(text)) {
      const segment = match[0];
      const first = segment.charCodeAt(0);
      if (first === 32 || first === 9) {
        if (segment.length > 1) tokens += Math.ceil(segment.length / 4);
      } else if (first === 10 || first === 13) {
        tokens += 1;
      } else if (first >= 48 && first <= 57) {
        tokens += Math.ceil(segment.length / 3);
      } else if ((first >= 65 && first <= 90) || (first >= 97 && first <= 122)) {
        tokens += Math.ceil(segment.length / 6);
      } else if (first < 128) {
        tokens += Math.ceil(segment.length / 2);
      } else {
        tokens += 1;
      }
    }
    return tokens;
  }
}

export const defaultCounter: TokenCounter = new HeuristicTokenCounter();
