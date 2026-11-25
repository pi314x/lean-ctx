// CSI sequences (colours, cursor moves), OSC sequences (titles, hyperlinks) and the remaining two-byte escapes.
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]/g;

export const stripAnsi = (text: string): string => text.replace(ANSI, '');

/**
 * Plain text as a terminal would finally show it: escapes removed, and for lines redrawn with `\r`
 * (progress bars, spinners) only the last state kept.
 */
export function cleanOutput(text: string): string[] {
  const lines = stripAnsi(text).split('\n');
  return lines.map((line) => {
    if (!line.includes('\r')) return line;
    const states = line.split('\r').filter((state) => state !== '');
    return states[states.length - 1] ?? '';
  });
}
