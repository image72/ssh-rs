// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors

import type { SshClient as WasmSshClient } from "../dist/ssh.js";

export type { SshClient } from "../dist/ssh.js";

export interface CreateSshClientOptions {
	/** Explicit wasm location; by default resolved relative to this module. */
	wasmUrl?: string | URL;
}

/**
 * Load the wasm engine once and return the low-level SSH client.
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
	/** Inbound bytes from the peer; `connectSshRust` replaces this handler. */
	onTcpData: ((data: Uint8Array) => void) | null;
	/** The peer closed its write side (EOF); `connectSshRust` replaces this handler. */
	onEnd?: (() => void) | null;
	/** The transport closed; `connectSshRust` replaces this handler. */
	onClose?: ((event?: { error?: Error }) => void) | null;
	/**
	 * Send bytes to the peer. The high-level bridge queues these writes and
	 * applies backpressure through the returned promise when present.
	 */
	write(data: Uint8Array): unknown;
	/** Close the underlying transport. */
	close(): unknown;
}

export interface SshConnectOptions {
	/** Open TCP stream carrying SSH bytes. */
	tcp: SshByteStream;
	/** Explicit wasm location; by default resolved relative to this module. */
	wasmUrl?: string | URL;
	/** Remote account name. */
	username: string;
	/** Password or keyboard-interactive password. */
	password?: string;
	/** OpenSSH/PEM private key. */
	privateKey?: string;
	/** Passphrase for `privateKey`. */
	privateKeyPassphrase?: string;
	/** Initial PTY columns (default 80). */
	cols?: number;
	/** Initial PTY rows (default 24). */
	rows?: number;
	/** Handshake/authentication timeout in milliseconds (default 20000). */
	connectTimeoutMs?: number;
	/** Bounded wait for SSH channel teardown in milliseconds (default 3000). */
	closeTimeoutMs?: number;
	/**
	 * Synchronous host-key decision; return false to reject the key.
	 *
	 * `fingerprint` is OpenSSH's `SHA256:<base64> <short type>` display form.
	 * `algorithm` is the full server key algorithm name, including its
	 * `ssh-` prefix when present.
	 */
	onHostKey: (fingerprint: string, algorithm: string) => boolean;
	/** PTY output. */
	onData: (bytes: Uint8Array) => void;
	/** Channel/transport errors. */
	onError?: (message: string) => void;
	/** Authentication and shell are ready. */
	onConnected?: () => void;
	/** The SSH channel closed; called at most once. */
	onDone?: () => void;
}

export interface SshSession {
	/** The TCP stream, for connection-table cleanup. */
	stream: SshByteStream;
	/** Queue stdin; false means the input was rejected or the session is closing. */
	write(data: string | Uint8Array): boolean;
	/** Send a PTY window-change; rows first, then columns. */
	resize(rows: number, cols: number): void;
	/** Close the SSH channel. Idempotent; the TCP stream follows after teardown. */
	close(): void;
}

/**
 * Connect a Rust/russh shell over an already-open Tailscale TCP stream.
 *
 * Throws `Error("host key rejected")` when `onHostKey` returns false; the
 * rejected connection cannot be reused.
 */
export function connectSshRust(options: SshConnectOptions): Promise<SshSession>;
