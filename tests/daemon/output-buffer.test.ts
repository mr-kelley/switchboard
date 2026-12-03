import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import {
  OutputBuffer,
  sanitizeForReplay,
  REPLAY_MODE_RESET,
} from '../../src/daemon/output-buffer';

describe('OutputBuffer', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sb-buf-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('appends data and tracks line count', () => {
    const buf = new OutputBuffer(1000);
    buf.append('line1\nline2\nline3');
    expect(buf.getLineCount()).toBe(3);
  });

  it('tracks total bytes', () => {
    const buf = new OutputBuffer(1000);
    buf.append('hello');
    expect(buf.getTotalBytes()).toBeGreaterThan(0);
  });

  it('evicts oldest lines when over capacity', () => {
    const buf = new OutputBuffer(5);
    buf.append('a\nb\nc\nd\ne\nf\ng\nh');
    expect(buf.getLineCount()).toBe(5);
    // Oldest lines should be evicted
    const all = buf.getAll();
    expect(all).not.toContain('a\n');
  });

  it('getAll returns all buffered data joined by newlines', () => {
    const buf = new OutputBuffer(1000);
    buf.append('line1\nline2');
    expect(buf.getAll()).toBe('line1\nline2');
  });

  it('clear empties the buffer', () => {
    const buf = new OutputBuffer(1000);
    buf.append('data');
    buf.clear();
    expect(buf.getLineCount()).toBe(0);
    expect(buf.getTotalBytes()).toBe(0);
  });

  it('generates replay chunks of bounded size', () => {
    const buf = new OutputBuffer(1000);
    // Add enough data to produce multiple chunks
    const line = 'x'.repeat(100) + '\n';
    for (let i = 0; i < 100; i++) {
      buf.append(line);
    }
    const chunks = [...buf.replayChunks(500)];
    expect(chunks.length).toBeGreaterThan(1);
    // Each chunk should be approximately <= 500 bytes (may slightly exceed due to line boundaries)
    for (const chunk of chunks) {
      expect(Buffer.byteLength(chunk, 'utf-8')).toBeLessThan(1000); // generous margin
    }
  });

  it('replay of empty buffer yields no chunks', () => {
    const buf = new OutputBuffer(1000);
    const chunks = [...buf.replayChunks()];
    expect(chunks).toHaveLength(0);
  });

  it('persists to disk and loads back', () => {
    const filePath = path.join(tmpDir, 'test.buf');
    const buf1 = new OutputBuffer(1000, filePath);
    buf1.append('line1\nline2\nline3');
    buf1.persistToDisk();

    const buf2 = new OutputBuffer(1000, filePath);
    expect(buf2.getLineCount()).toBe(3);
    expect(buf2.getAll()).toBe('line1\nline2\nline3');
  });

  it('clear removes the persist file', () => {
    const filePath = path.join(tmpDir, 'test.buf');
    const buf = new OutputBuffer(1000, filePath);
    buf.append('data');
    buf.persistToDisk();
    expect(fs.existsSync(filePath)).toBe(true);

    buf.clear();
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('handles loading from nonexistent file gracefully', () => {
    const filePath = path.join(tmpDir, 'nonexistent.buf');
    const buf = new OutputBuffer(1000, filePath);
    expect(buf.getLineCount()).toBe(0);
  });

  it('evicts on load when file exceeds capacity', () => {
    const filePath = path.join(tmpDir, 'big.buf');
    fs.writeFileSync(filePath, 'a\nb\nc\nd\ne\nf\ng\nh\ni\nj', 'utf-8');
    const buf = new OutputBuffer(5, filePath);
    expect(buf.getLineCount()).toBe(5);
  });

  describe('replay sanitization', () => {
    it('strips OSC color-query replies (the symptom the user sees as literal rgb:...)', () => {
      const osc = '\x1b]10;rgb:cdcd/d6d6/f4f4\x07' +
                  '\x1b]11;rgb:1e1e/1e1e/2e2e\x07' +
                  '\x1b]12;rgb:f5f5/e0e0/dcdc\x07';
      expect(sanitizeForReplay(`prefix${osc}suffix`)).toBe('prefixsuffix');
    });

    it('strips OSC replies terminated by ST (ESC backslash) as well as BEL', () => {
      const osc = '\x1b]10;rgb:cdcd/d6d6/f4f4\x1b\\';
      expect(sanitizeForReplay(`before${osc}after`)).toBe('beforeafter');
    });

    it('strips palette-color-query replies (OSC 4)', () => {
      expect(sanitizeForReplay('\x1b]4;7;rgb:aaaa/bbbb/cccc\x07done')).toBe('done');
    });

    it('strips SGR mouse events so mouse motion does not leak as prompt input', () => {
      const chunk = 'prompt\x1b[<35;10;20M\x1b[<35;11;20M$ ls';
      expect(sanitizeForReplay(chunk)).toBe('prompt$ ls');
    });

    it('strips legacy X10/X11 mouse events (CSI M + 3 bytes)', () => {
      const chunk = 'before\x1b[M !"after';
      expect(sanitizeForReplay(chunk)).toBe('beforeafter');
    });

    it('strips mouse-tracking mode toggles so the terminal does not stay in a stale mode', () => {
      const chunk = 'start\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?2004h' +
                    'content\x1b[?1000l\x1b[?1006lend';
      expect(sanitizeForReplay(chunk)).toBe('startcontentend');
    });

    it('strips cursor-position reports and device-attribute replies', () => {
      const chunk = 'a\x1b[24;80Rb\x1b[?65;1;6cc';
      expect(sanitizeForReplay(chunk)).toBe('abc');
    });

    it('preserves color SGR, cursor movement, and plain text', () => {
      const chunk = '\x1b[31mred\x1b[0m \x1b[2Acursor-up \x1b[H';
      expect(sanitizeForReplay(chunk)).toBe(chunk);
    });

    it('replayChunks({sanitize:true}) appends a mode-reset trailer so stale modes are cleared', () => {
      const buf = new OutputBuffer(100);
      buf.append('hello');
      const chunks = Array.from(buf.replayChunks(undefined, { sanitize: true }));
      expect(chunks[chunks.length - 1]).toBe(REPLAY_MODE_RESET);
    });

    it('replayChunks() without sanitize emits raw content and no trailer (back-compat)', () => {
      const buf = new OutputBuffer(100);
      buf.append('hello\x1b]10;rgb:aa/bb/cc\x07');
      const chunks = Array.from(buf.replayChunks());
      const joined = chunks.join('');
      expect(joined).toContain('rgb:aa/bb/cc');
      expect(joined).not.toContain(REPLAY_MODE_RESET);
    });

    it('replayChunks({sanitize:true}) strips garbage from the data chunks themselves', () => {
      const buf = new OutputBuffer(100);
      buf.append('visible\x1b]11;rgb:1e/1e/2e\x07more');
      const chunks = Array.from(buf.replayChunks(undefined, { sanitize: true }));
      const joined = chunks.slice(0, -1).join(''); // exclude trailer
      expect(joined).toBe('visiblemore');
    });
  });
});
