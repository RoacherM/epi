// Shared terminal-sequence sanitisation (F05): strips CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC,
// lone ESC, C0/C1 control characters and Unicode bidi overrides so untrusted files, tool output,
// model text, web metadata and paths can never inject terminal commands (OSC 0, OSC 52, CSI 2J,
// alt-screen switches, etc.) into the user's terminal.

// Matches:
// - CSI: ESC [ params intermediates final
// - OSC: ESC ] payload (BEL | ST | end-of-string for unterminated OSC)
// - DCS / SOS / PM / APC: ESC (P|X|^|_) payload (ST | end-of-string)
// - nF / 2-byte ESC sequences: ESC [ -/]+ [@-~] or ESC [@-Z\\-_]
// - Any remaining lone ESC
const ESCAPE_SEQUENCES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|[ -/]+[@-~]|[@-Z\\-_])|\x1b/g;

// C0 controls excluding \n (0x0a) and \t (0x09), plus DEL/C1 (0x7f-0x9f) and bidi overrides.
const UNSAFE_MULTILINE_CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

// All C0/C1 controls (including CR/LF/TAB) and bidi overrides, for single-line labels/paths/titles.
const UNSAFE_SINGLELINE_CONTROLS = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/** Strip all terminal escape sequences and unsafe controls while preserving newlines and tabs. */
export function sanitizeTerminalText(text: string): string {
  if (!/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)) return text;
  return text
    .replace(/\r\n/g, "\n")
    .replace(ESCAPE_SEQUENCES, "")
    .replace(UNSAFE_MULTILINE_CONTROLS, "");
}

/** Strip all terminal escape sequences, line breaks and unsafe controls for single-line fields. */
export function sanitizeTerminalLine(text: string): string {
  if (!/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/.test(text)) return text;
  return text
    .replace(ESCAPE_SEQUENCES, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(UNSAFE_SINGLELINE_CONTROLS, "");
}
