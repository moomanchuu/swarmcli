import { stripAnsi } from '../drivers/pty-driver.js';

export interface SanitizeOptions {
  /** Keep newlines (tabs become spaces). Defaults to collapsing to one line. */
  multiline?: boolean;
  /** Truncate the cleaned text to this many characters. */
  maxLength?: number;
}

// C0 controls except \t and \n, DEL, and C1 controls (0x80-0x9f, including 8-bit CSI/OSC).
const CONTROL_EXCEPT_NEWLINE_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
// Bidirectional overrides/isolates that can visually reorder text (Trojan Source).
const BIDI_CONTROL_RE = /[‪-‮⁦-⁩‎‏؜]/g;

/**
 * Make agent-sourced text safe to render in the terminal UI.
 *
 * Removes CSI/OSC/ESC sequences (OSC 52 clipboard writes, OSC 8 hyperlinks,
 * title changes, cursor movement), every remaining C0/C1 control character,
 * and bidi override characters. By default the result is a single line.
 */
export function sanitizeTerminalText(value: unknown, options: SanitizeOptions = {}): string {
  if (value === undefined || value === null) return '';
  let text = stripAnsi(String(value)).replace(/\r\n?/g, '\n');
  text = text.replace(BIDI_CONTROL_RE, '');
  text = text.replace(/\t/g, ' ');
  // Also removes a lone ESC left behind by a malformed or unterminated sequence.
  text = text.replace(CONTROL_EXCEPT_NEWLINE_RE, '');
  if (!options.multiline) {
    text = text.replace(/\n+/g, ' ');
  }
  if (options.maxLength !== undefined && text.length > options.maxLength) {
    text = `${text.slice(0, Math.max(0, options.maxLength - 1))}…`;
  }
  return text;
}

/** Sanitize and split multi-line agent output into non-empty display lines. */
export function sanitizeLines(value: unknown): string[] {
  return sanitizeTerminalText(value, { multiline: true })
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}
