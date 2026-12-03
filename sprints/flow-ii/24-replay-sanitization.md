---
sprint: 24
title: Strip terminal replies and mouse-tracking state from replay stream
milestone: Flow II (polish)
status: implemented
issue: n/a (surfaced from daily use, 2026-12-03)
---

# Goal
On client restart (or any session replay) the terminal should come back clean — the shell prompt as it was, no visual artefacts, no stale mouse-tracking state.

# Problem

Shell sessions, after a client restart, displayed sequences like

```
0c10;rgb:cdcd/d6d6/f4f411;rgb:1e1e/1e1e/2e2e12;2$y
```

on the prompt, and mouse motion added more garbage text until `Ctrl+C` cleared it.

### Root cause

The daemon's `OutputBuffer` stores the raw PTY byte stream and the replay sites in `daemon.ts` (`handleClientConnect` + `handleReplayRequest`) send chunks verbatim to reconnecting clients. That stream contains sequences that are meaningful only when a terminal and program are live-handshaking:

1. **OSC color-query replies.** xterm.js asks the shell for fg/bg/cursor colors on connect; the shell's answer gets recorded, then on reconnect is re-fed to a fresh xterm with no pending query — it prints as literal text. The `rgb:cdcd/d6d6/f4f4` literal above is the DPI reply payload.
2. **Mouse-tracking mode toggles.** A now-exited program enabled mouse tracking; on replay the client's terminal re-enters the mode but nothing is consuming the events. Mouse motion then falls through as SGR mouse CSI sequences the shell sees as literal input.
3. **SGR/X11/X10 mouse events** already buffered — same symptom.
4. **Device-attribute replies** and **cursor-position reports** — same class of bug, less visible.

# Design

Sanitize at **replay time**, not at **capture time**. Keep the stored buffer faithful to the PTY so future consumers that want raw bytes are not blocked.

### New exports in `output-buffer.ts`

- `REPLAY_STRIP_PATTERN` — one regex alternation matching:
  - OSC N;rgb:… with either BEL (`\x07`) or ST (`\x1b\\`) terminator — covers OSC 10/11/12/19 and OSC 4 palette.
  - CSI device-attributes reply (`\x1b[?…c`).
  - CSI cursor-position report (`\x1b[N;NR`).
  - SGR extended mouse event (`\x1b[<…M/m`).
  - X10/X11 legacy mouse event (`\x1b[M` + 3 raw bytes).
  - Mouse-tracking / bracketed-paste mode toggles (`\x1b[?9/1000..1006/1015/2004 h/l`). Stripping these is not lossy — a live program that needs mouse support re-emits the enable sequence on its next redraw.
- `REPLAY_MODE_RESET` — a short sequence sent at the very end of the sanitized replay that disables each tracking mode we care about, so the client terminal is not left in a stale mode if the buffer happened to contain an enable without a matching disable.
- `sanitizeForReplay(chunk)` — pure function. Exported for test.

### Opt-in flag on `replayChunks`

`replayChunks(chunkSize?, { sanitize?: boolean })`. When `sanitize: true`, each yielded chunk is run through `sanitizeForReplay` and a final `REPLAY_MODE_RESET` chunk is yielded after the buffered content. Default `false` preserves back-compat for any raw-stream consumer.

Both replay sites in `daemon.ts` opt in to `sanitize: true`.

### Preserved

- SGR color attributes, cursor movement, line-drawing, plain text, newlines — untouched by the regex. Only live-handshake artefacts and mouse-mode state are stripped.

# Scope of this sprint

- Pure sanitizer + mode-reset constant in `output-buffer.ts`.
- Opt-in `sanitize` flag on `OutputBuffer.replayChunks`.
- Both daemon replay call-sites switched to `{ sanitize: true }`.

# Non-goals

- Intercepting live PTY output (would change terminal behavior for working sessions).
- Replay-time rewrites that preserve screen layout (e.g. parsing SGR state to replay a terminal screen-grab). Out of scope and solved by xterm.js's own state.
- Fixing shells that aggressively emit OSC without expecting a reply (upstream problem).

# Tests

Added 10 tests under a `replay sanitization` describe block in `tests/daemon/output-buffer.test.ts`:

- Each class of stripped sequence (color reply BEL, color reply ST, palette OSC, SGR mouse, X10/X11 mouse, cursor report, device attributes, mode toggles).
- `replayChunks({ sanitize: true })` appends `REPLAY_MODE_RESET` as its last chunk.
- `replayChunks()` without `sanitize` emits raw content and no trailer (back-compat).
- Color SGR and cursor movement survive sanitization.

Full suite: 372/372 pass.
