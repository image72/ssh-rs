<!-- SPDX-License-Identifier: MIT -->
<!-- Copyright (C) 2026 ssh-rs contributors -->

# ssh-rs test report

Date: 2026-12-17 · Platform: macOS arm64 · Node.js v24.22.3 · sshd on
`127.0.0.1:22` (OpenSSH, ed25519 key) · wasm build: Rust + wasm-bindgen 0.2.x +
wasm-opt 133 (Binaryen)

Covers the wasm engine (`dist/`), the JS bridge (`src/`), and the interactive
TUI demo (`test-node-interactive.mjs`).

## Verdict

| Area | Result |
| --- | --- |
| SSH connect / auth / shell (password + public key) | ✅ pass |
| Concurrency (10, 40, 20 interleaved, 100 churned) | ✅ pass, 0 failures, 0 cross-talk |
| JS heap / external memory | ✅ flat (no JS leak) |
| Wasm linear memory | ⚠️ grows ~65–148 KB/session, never shrinks (see below) |
| Interactive TUI (shell passthrough, command bar, memory/latency readout) | ✅ pass |
| `npm run check` (dist + compressed artifacts) | ✅ pass |

## Build artifacts

| Artifact | Before `wasm-opt` | After `wasm-opt -Oz` | With `lol_alloc` (current) |
| --- | ---: | ---: | ---: |
| `ssh_bg.wasm` | 1,863,904 B | 1,085,480 B (−41.8%) | 1,077,852 B |
| `ssh_bg.wasm.br` | 397,041 B | 357,754 B (−9.9%) | 355,448 B |
| `ssh_bg.wasm.gz` | 508,620 B | 443,145 B (−12.9%) | 439,850 B |
| `ssh-rs.min.js` | — | 12,604 B | 12,604 B |

`panic = "abort"` and debug stripping were measured and add nothing here
(0 B and 1,480 B respectively), so they are not enabled.

## Memory usage records

Measured as Node `process.memoryUsage()` after `global.gc()`; full
connect → auth → shell → close cycles against local sshd.

### Per-session cycle (120 cycles, current build)

| Cycle | rss | heapUsed | external | arrayBuffers |
| ---: | ---: | ---: | ---: | ---: |
| baseline | 15.5 MB | 4.1 MB | 2.0 MB | 0.1 MB |
| 30 | 55.7 MB | 5.5 MB | 4.0 MB | 0.4 MB |
| 60 | 60.8 MB | 5.7 MB | 3.9 MB | 0.3 MB |
| 90 | 61.1 MB | 5.9 MB | 3.9 MB | 0.2 MB |
| 120 | 61.9 MB | 6.1 MB | 3.9 MB | 0.2 MB |

- JS heap: flat after warm-up (+2.0 MB over 120 sessions, GC-managed).
- `external` / `arrayBuffers`: flat (no JS-side leak).
- Non-JS RSS (wasm linear memory + native): +42.5 MB after warm-up.
- Steady-state drift (100 sessions after 40 warm-up): **65 KB/session**
  (53.4 → 59.7 MB).
- 150-cycle run: rss 52.7 → 67.2 MB; drift over the last 100 cycles
  ≈ 8.7 MB.
- A/B comparison: TCP connect/close alone = 4 KB/conn; full SSH session =
  65–148 KB/session → the growth is in the wasm/SSH layer, not sockets.

### Allocator experiment

Swapping the default allocator for `lol_alloc::LockedAllocator<FreeListAllocator>`
was measured: drift was unchanged (cycle 30 → 120: 56.5 → 63.9 MB). The
retained memory is wasm linear memory, which cannot shrink once grown; per-
session high-water marks are not returned to the host.

### Concurrency (detect-concurrency)

| Test | Sessions | Result | Memory |
| --- | ---: | --- | --- |
| Concurrent shell sessions | 10 | 10/10 ok, 0 cross-talk, 239 ms | rss 40.9 MB |
| High fan-out | 40 | 40/40 ok, 0 cross-talk, 614 ms | rss 50.7 MB |
| Interleaved `write` + `resize` | 20 | 20/20 isolated, 0 cross-talk | — |
| Churn (10 waves × 10 concurrent) | 100 | 100 ok, 0 errors | rss 45.1 MB |

Each concurrent session received only its own output marker; foreign tokens
were 0. Concurrency itself does not amplify the per-session drift.

## Interactive TUI (`test-node-interactive.mjs`)

Status header, scrolling PTY transcript, live stats bar, and a local command
bar (opencode-style). Keystrokes go straight to the remote shell; `Ctrl+O`
opens the command bar.

| Feature | Check | Result |
| --- | --- | --- |
| Shell passthrough | `echo FINAL_CHECK_1 && uname -s` | ✅ `FINAL_CHECK_1` + `Darwin` |
| Remote output rendering | `uname -a` | ✅ full output in transcript |
| Command bar open | `Ctrl+O` | ✅ prompt `/` shown |
| Latency measurement (`/ping`) | echo round-trip token | ✅ **rtt 8 ms** |
| Command bar closes and restores shell | `echo AFTER_CMD` after `/ping` | ✅ printed |
| Live memory readout | stats bar every `SSH_MEM_INTERVAL_MS` (1000 ms) | ✅ rss/heap/ext/buffers |
| Host-key pinning | `SSH_HOST_KEY`, `SSH_TRUST_HOST_KEY=1`, trust prompt | ✅ |
| Auth | `SSH_PASSWORD` or `SSH_PRIVATE_KEY_PATH` (+ passphrase) | ✅ |
| Keys | printable, Enter, Tab, Backspace, arrows (CSI + SS3) | ✅ via `key.sequence` |

### Bugs found and fixed during TUI testing

1. Every keystroke was sent twice (`ppwwdd\r\r` → shell exit 127): the keypress
   listener had been attached to `screen`, `transcript`, and `header`. Fixed by
   keeping a single `screen.on("keypress", …)` listener.
2. Command bar never closed after Enter and `/ping` stayed on screen: `focus()`
   was called before `readInput(cb)`, and `inputOnFocus: true` starts its own
   `readInput` on focus; `readInput` ignores a second call while `_reading`,
   so the callback was dropped. Fixed by removing `inputOnFocus` and letting
   `readInput` own focus (it restores the prior focus on completion).
3. `test-node-interactive.mjs` originally required `SSH_PASSWORD` only; added
   `SSH_PRIVATE_KEY_PATH` / `SSH_PRIVATE_KEY_PASSPHRASE` like the login test.

### Unsupported / limitations

- One shell channel per `SshClient`; no SFTP/SCP, port forwarding, agent
  forwarding, X11 (same as the engine).
- PTY type fixed to `xterm-256color`; host-key callback is synchronous.
- The TUI is a line-oriented transcript, not a VT emulator: remote ANSI/OSC
  sequences and the remote line editor are passed through as raw text; full-
  screen apps (vim, top) are not rendered as a terminal. Use the browser demo
  (WTerm) for a real emulator.
- No terminfo/color decoding, mouse selection, or scrollback search in the TUI.
- Keys are forwarded with no artificial delay; the only timer is the 1 s stats
  refresh (`SSH_MEM_INTERVAL_MS`). Measured round-trip on loopback: 8 ms.
- Wasm linear memory never shrinks: long-lived pages that reconnect thousands
  of times will keep the high-water mark (~65 KB/session here). Creating one
  `SshClient` per connection contributes to it; reusing a connection avoids it.

## How to reproduce

```sh
# root: build + validate artifacts
npm run build && npm run check

# headless Node demo
SSH_USER=$USER SSH_PRIVATE_KEY_PATH=$HOME/.ssh/id_ed25519 npm run demo:node

# interactive TUI demo
SSH_USER=$USER SSH_PRIVATE_KEY_PATH=$HOME/.ssh/id_ed25519 npm run demo:interactive
```

In the TUI: type to use the remote shell; `Ctrl+O` then `ping`, `mem`,
`resize`, `clear`, `help`, `quit`; `Ctrl+C` exits.
