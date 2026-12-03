import * as fs from 'fs';
import * as path from 'path';

const DEFAULT_CHUNK_SIZE = 64 * 1024; // 64KB per replay chunk

/**
 * Terminal escape sequences that are meaningful only while a terminal and
 * program are live-connected. If they leak into the daemon's output buffer
 * and get replayed to a reconnecting client, xterm.js re-processes them and
 * either (a) prints their payload as literal text or (b) leaves the terminal
 * in a mode (e.g. mouse-tracking) that no live program is consuming — the
 * user then sees garbage on the prompt when they move the mouse.
 *
 * REPLAY_STRIP_PATTERN matches sequences we want to drop from the replay
 * stream. Content (printable text, cursor-movement, SGR colors, line drawing)
 * is left alone.
 *
 * REPLAY_MODE_RESET is appended after the sanitized replay so any mode the
 * buffer left us in (mouse-tracking, bracketed paste) is cleared before the
 * next live byte arrives. Programs that genuinely need mouse support re-emit
 * the enable sequence when they redraw.
 */
export const REPLAY_STRIP_PATTERN = new RegExp(
  [
    // OSC color-query replies — these are what we see as literal
    // `10;rgb:cdcd/d6d6/f4f411;rgb:1e1e/1e1e/2e2e12` in a stale terminal.
    // Terminator is BEL (\x07) or ST (\x1b\\).
    '\\x1b\\][0-9]+(;[0-9]+)?;rgb:[^\\x07\\x1b]*(\\x07|\\x1b\\\\)',
    // CSI device-attributes reply, e.g. `\x1b[?65;1;6c`.
    '\\x1b\\[\\?[0-9;]*c',
    // CSI cursor-position report, e.g. `\x1b[24;80R`.
    '\\x1b\\[[0-9]+;[0-9]+R',
    // SGR extended mouse events, e.g. `\x1b[<35;1;1M`.
    '\\x1b\\[<[0-9;]+[Mm]',
    // X10/X11 legacy mouse events: ESC [ M + three raw bytes.
    '\\x1b\\[M.{3}',
    // Mouse-tracking / bracketed-paste mode toggles. Faithful replay of these
    // leaves the terminal in a mode nothing is reading from, which is exactly
    // the "garbage on mouse move" symptom.
    '\\x1b\\[\\?(9|1000|1001|1002|1003|1004|1005|1006|1015|2004)[hl]',
  ].join('|'),
  'g',
);

export const REPLAY_MODE_RESET =
  '\x1b[?1000l' + // disable X11 mouse report
  '\x1b[?1002l' + // disable cell-motion mouse tracking
  '\x1b[?1003l' + // disable all-motion mouse tracking
  '\x1b[?1006l' + // disable SGR extended mouse
  '\x1b[?1015l' + // disable urxvt mouse
  '\x1b[?9l'    + // disable X10 compat mouse
  '\x1b[?2004l';  // disable bracketed paste

/** Strip terminal replies/mouse events/mode toggles that only make sense live. */
export function sanitizeForReplay(chunk: string): string {
  return chunk.replace(REPLAY_STRIP_PATTERN, '');
}

export class OutputBuffer {
  private data: string[] = [];
  private totalBytes = 0;
  private maxLines: number;
  private persistPath: string | null;
  private dirty = false;

  constructor(maxLines: number, persistPath?: string) {
    this.maxLines = maxLines;
    this.persistPath = persistPath || null;

    if (this.persistPath) {
      this.loadFromDisk();
    }
  }

  append(chunk: string): void {
    // Split into lines, preserving escape sequences
    const lines = chunk.split('\n');

    for (const line of lines) {
      this.data.push(line);
      this.totalBytes += Buffer.byteLength(line, 'utf-8');
    }

    // Evict oldest lines if over capacity
    while (this.data.length > this.maxLines) {
      const removed = this.data.shift()!;
      this.totalBytes -= Buffer.byteLength(removed, 'utf-8');
    }

    this.dirty = true;
  }

  getTotalBytes(): number {
    return this.totalBytes;
  }

  getLineCount(): number {
    return this.data.length;
  }

  /**
   * Generate replay chunks of approximately chunkSize bytes each.
   * Returns an iterator of string chunks.
   *
   * When `sanitize` is true (the default for client-facing replay),
   * each chunk is passed through `sanitizeForReplay` and a final
   * `REPLAY_MODE_RESET` chunk is yielded after the buffered content
   * so the client's terminal is not left in a stale mouse-tracking
   * or bracketed-paste mode.
   */
  *replayChunks(
    chunkSize: number = DEFAULT_CHUNK_SIZE,
    options: { sanitize?: boolean } = {},
  ): Generator<string> {
    const sanitize = options.sanitize === true;
    let current = '';
    let currentBytes = 0;

    for (let i = 0; i < this.data.length; i++) {
      const line = this.data[i];
      const sep = i < this.data.length - 1 ? '\n' : '';
      const piece = line + sep;
      const pieceBytes = Buffer.byteLength(piece, 'utf-8');

      if (currentBytes + pieceBytes > chunkSize && current.length > 0) {
        yield sanitize ? sanitizeForReplay(current) : current;
        current = piece;
        currentBytes = pieceBytes;
      } else {
        current += piece;
        currentBytes += pieceBytes;
      }
    }

    if (current.length > 0) {
      yield sanitize ? sanitizeForReplay(current) : current;
    }
    if (sanitize) {
      yield REPLAY_MODE_RESET;
    }
  }

  /**
   * Get all buffered data as a single string.
   */
  getAll(): string {
    return this.data.join('\n');
  }

  clear(): void {
    this.data = [];
    this.totalBytes = 0;
    this.dirty = true;
    if (this.persistPath && fs.existsSync(this.persistPath)) {
      try {
        fs.unlinkSync(this.persistPath);
      } catch {
        // Ignore cleanup errors
      }
    }
  }

  persistToDisk(): void {
    if (!this.persistPath || !this.dirty) return;
    try {
      const dir = path.dirname(this.persistPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.persistPath, this.data.join('\n'), 'utf-8');
      this.dirty = false;
    } catch {
      console.warn(`Failed to persist output buffer to ${this.persistPath}`);
    }
  }

  private loadFromDisk(): void {
    if (!this.persistPath || !fs.existsSync(this.persistPath)) return;
    try {
      const raw = fs.readFileSync(this.persistPath, 'utf-8');
      if (raw.length > 0) {
        const lines = raw.split('\n');
        this.data = lines;
        this.totalBytes = Buffer.byteLength(raw, 'utf-8');
        // Evict if loaded data exceeds capacity
        while (this.data.length > this.maxLines) {
          const removed = this.data.shift()!;
          this.totalBytes -= Buffer.byteLength(removed, 'utf-8');
        }
      }
    } catch {
      // Ignore load errors — start with empty buffer
    }
  }
}
