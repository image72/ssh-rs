// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors

import type { SshClient as WasmSshClient } from "../dist/ssh.js";

export type { SshClient } from "../dist/ssh.js";

export interface CreateSshClientOptions {
	/** Optional; defaults to undefined and is resolved relative to this module. */
	wasmUrl?: string | URL;
}

/**
 * Load the wasm engine once and return the low-level SSH client. The options
 * argument is optional and defaults to `{}`.
 *
 * The returned client still needs `create_transport()` before `connect()`.
 */
export function createSshClient(options?: CreateSshClientOptions): Promise<WasmSshClient>;

/**
 * The byte-stream contract `ssh-rs` needs. `TailscaleTcpStream` from
 * `@unkernel/tailscale/tcp` implements it, but any TCP-like stream can:
 * the SSH engine never imports the Tailscale client.
 */
export interface SshByteStream {
	/** Required inbound-byte handler; `connectSshRust` replaces it temporarily. */
	onTcpData: ((data: Uint8Array) => void) | null;
	/** Optional EOF handler; defaults to absent and is replaced temporarily. */
	onEnd?: (() => void) | null;
	/** Optional close handler; defaults to absent and is replaced temporarily. */
	onClose?: ((event?: { error?: Error }) => void) | null;
	/**
	 * Required write handler. The high-level bridge queues these writes and
	 * applies backpressure through a returned Promise; the low-level russh
	 * adapter requires a synchronous `boolean` acknowledgement.
	 */
	write(data: Uint8Array): boolean | Promise<void>;
	/** Optional close handler; defaults to absent; may return a Promise. */
	close?(): void | Promise<void>;
}

export interface SshConnectOptions {
	/** Required already-open byte stream. */
	tcp: SshByteStream;
	/** Optional; defaults to `undefined`, then resolves `./ssh_bg.wasm` beside this module, then `../dist/ssh_bg.wasm`. */
	wasmUrl?: string | URL;
	/** Required remote account name. */
	username: string;
	/** Optional; defaults to `""`; password/keyboard-interactive password. */
	password?: string;
	/** Optional; defaults to `""`; OpenSSH/PEM private key. */
	privateKey?: string;
	/** Optional; defaults to `""`; passphrase for `privateKey`. */
	privateKeyPassphrase?: string;
	/**
	 * Optional; defaults to `""`. When non-empty the channel runs `command`
	 * through the remote user's shell (exec request) instead of opening an
	 * interactive PTY + shell.
	 */
	command?: string;
	/** Optional; defaults to `80` when omitted or non-positive. */
	cols?: number;
	/** Optional; defaults to `24` when omitted or non-positive. */
	rows?: number;
	/** Optional; defaults to `20000` ms for handshake/auth/PTY setup. */
	connectTimeoutMs?: number;
	/** Optional; defaults to `3000` ms for channel teardown and queue drain. */
	closeTimeoutMs?: number;
	/**
	 * Required host-key decision; return or resolve false to reject the key.
	 * A Promise result is awaited inside the handshake (for a trust dialog).
	 *
	 * `fingerprint` is OpenSSH's `SHA256:<base64> <short type>` display form.
	 * `algorithm` is the full server key algorithm name, including its
	 * `ssh-` prefix when present.
	 */
	onHostKey: (fingerprint: string, algorithm: string) => boolean | Promise<boolean>;
	/** Required PTY output callback, or exec stdout when `command` is set. */
	onData: (bytes: Uint8Array) => void;
	/**
	 * Optional exec stderr callback. Only meaningful with `command`; without
	 * it the streams stay merged on `onData`. When omitted on an exec
	 * channel, stderr falls back to `onData`.
	 */
	onStderr?: (bytes: Uint8Array) => void;
	/** Optional; defaults to no-op; first channel/transport error. */
	onError?: (message: string) => void;
	/** Optional; defaults to no-op; called after authentication and shell setup. */
	onConnected?: () => void;
	/**
	 * Optional; defaults to no-op; called at most once when the channel
	 * closes. `code` is the server-reported exit status or `null`, `signal`
	 * the exit signal name or `null`.
	 */
	onDone?: (exit?: { code: number | null; signal: string | null }) => void;
}

export interface SshSession {
	/** The TCP stream, for connection-table cleanup. */
	stream: SshByteStream;
	/** Queue stdin; false means the input was rejected or the session is closing. */
	write(data: string | Uint8Array): boolean;
	/**
	 * Send SSH channel EOF to half-close stdin; the channel stays open so the
	 * peer can finish stdout/stderr and report the exit status. Idempotent.
	 * A no-op once the session is closing.
	 */
	endStdin(): void;
	/** Send a PTY window-change; rows first, then columns. A no-op on an exec channel. */
	resize(rows: number, cols: number): void;
	/**
	 * Send SSH EOF and Close, then resolve after the channel completes and the
	 * queued bytes have drained. Idempotent; the TCP stream follows.
	 */
	close(): Promise<void>;
}

/**
 * Connect a Rust/russh shell over an already-open byte stream. Options are
 * required or optional as marked in `SshConnectOptions`; numeric defaults are
 * applied in the implementation.
 *
 * Throws `Error("host key rejected")` when `onHostKey` returns false; the
 * rejected connection cannot be reused.
 */
export function connectSshRust(options: SshConnectOptions): Promise<SshSession>;

export interface SshExecResult {
	/** Raw stdout bytes. */
	stdout: Uint8Array;
	/** Raw stderr bytes. */
	stderr: Uint8Array;
	/** UTF-8 decoded stdout. */
	stdoutText: string;
	/** UTF-8 decoded stderr. */
	stderrText: string;
	/** The exit status, or `null` when the server reported none. */
	code: number | null;
	/** The exit signal name, or `null`. */
	signal: string | null;
}

export interface SshExecOptions extends Omit<SshConnectOptions, "command" | "onData" | "onStderr"> {
	/** Required; run through the remote user's shell (exec request). */
	command: string;
	/** Optional stdin fed to the command, followed by SSH channel EOF. */
	stdin?: string | Uint8Array;
	/**
	 * Optional; bounds the command run time in ms. `0` or omitted means no
	 * limit. This does not cover the connect handshake (see
	 * `connectTimeoutMs`); on expiry the channel is closed and the Promise
	 * rejects with a timeout error.
	 */
	timeoutMs?: number;
	/** Optional; aborts the command, closing the channel and rejecting. */
	signal?: AbortSignal;
	/**
	 * Optional; defaults to `true`. When `false` the output is not collected
	 * internally (`stdout`/`stderr` resolve empty); use `onData`/`onStderr`
	 * to stream it instead.
	 */
	collectOutput?: boolean;
	/**
	 * Optional; defaults to `0` (unlimited). When positive, the collected
	 * stdout or stderr exceeding this many bytes rejects the Promise.
	 */
	maxOutputBytes?: number;
	/** Optional; output is collected internally unless `collectOutput` is false. */
	onData?: (bytes: Uint8Array) => void;
	/** Optional; output is collected internally unless `collectOutput` is false. */
	onStderr?: (bytes: Uint8Array) => void;
}

/**
 * Run a single command over SSH and collect its output and exit status.
 *
 * Opens an exec channel (no PTY), feeds `stdin` when given and then
 * half-closes stdin (SSH channel EOF) so commands that wait for EOF, like
 * `cat`, can finish. Resolves once the channel closes. Output is collected
 * internally unless `collectOutput` is `false`; `onData`/`onStderr` are still
 * honored when supplied.
 *
 * Throws `Error("host key rejected")` when `onHostKey` rejects, `Error` when
 * `command` is empty, and `Error` on timeout, abort or output overflow.
 */
export function execSshCommand(options: SshExecOptions): Promise<SshExecResult>;

export interface SshExecStreamOptions extends Omit<SshConnectOptions, "command" | "onData" | "onStderr"> {
	/** Required; run through the remote user's shell (exec request). */
	command: string;
	/** Optional stdin fed to the command, followed by SSH channel EOF. */
	stdin?: string | Uint8Array;
	/** Optional; aborts the command, closing the channel and erroring the streams. */
	signal?: AbortSignal;
	/**
	 * Optional; defaults to 1 MiB per stream. Bounds each output stream's
	 * queue; smaller values apply backpressure to the SSH channel sooner.
	 */
	highWaterMarkBytes?: number;
}

export interface SshExecStreamResult {
	/** Live stdout; read with `for await` or `pipeTo`. Backpressured. */
	stdout: ReadableStream<Uint8Array>;
	/** Live stderr; read with `for await` or `pipeTo`. Backpressured. */
	stderr: ReadableStream<Uint8Array>;
	/** Resolves with the exit status once the channel closes. */
	done: Promise<{ code: number | null; signal: string | null }>;
}

/**
 * Run a single command over SSH and stream its output as web streams with
 * real backpressure.
 *
 * Returns immediately with `stdout`/`stderr` `ReadableStream`s and a `done`
 * Promise for the exit status. Output flows through the streams as it
 * arrives; when a stream's queue is full the SSH read loop waits for the
 * consumer to drain it, and SSH flow control pushes back on the server, so
 * memory stays bounded by `highWaterMarkBytes` per stream. After `stdin` is
 * written the bridge half-closes stdin (SSH channel EOF), so commands that
 * read until EOF, like `cat`, complete. Cancelling either stream aborts the
 * command.
 *
 * Throws `Error("host key rejected")` when `onHostKey` rejects (as a rejected
 * `done` Promise), and `Error` synchronously when `command` is empty.
 */
export function execSshStream(options: SshExecStreamOptions): SshExecStreamResult;
