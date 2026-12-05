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
	/** Optional; defaults to `80` when omitted or non-positive. */
	cols?: number;
	/** Optional; defaults to `24` when omitted or non-positive. */
	rows?: number;
	/** Optional; defaults to `20000` ms for handshake/auth/PTY setup. */
	connectTimeoutMs?: number;
	/** Optional; defaults to `3000` ms for channel teardown and queue drain. */
	closeTimeoutMs?: number;
	/**
	 * Required synchronous host-key decision; return false to reject the key.
	 *
	 * `fingerprint` is OpenSSH's `SHA256:<base64> <short type>` display form.
	 * `algorithm` is the full server key algorithm name, including its
	 * `ssh-` prefix when present.
	 */
	onHostKey: (fingerprint: string, algorithm: string) => boolean;
	/** Required PTY output callback. */
	onData: (bytes: Uint8Array) => void;
	/** Optional; defaults to no-op; first channel/transport error. */
	onError?: (message: string) => void;
	/** Optional; defaults to no-op; called after authentication and shell setup. */
	onConnected?: () => void;
	/** Optional; defaults to no-op; called at most once when the channel closes. */
	onDone?: () => void;
}

export interface SshSession {
	/** The TCP stream, for connection-table cleanup. */
	stream: SshByteStream;
	/** Queue stdin; false means the input was rejected or the session is closing. */
	write(data: string | Uint8Array): boolean;
	/** Send a PTY window-change; rows first, then columns. */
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
