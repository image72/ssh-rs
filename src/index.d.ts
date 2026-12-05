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
	/** Send bytes to the peer (sync or async; backpressure is the stream's job). */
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
	/** Synchronous host-key decision; return false to reject the key. */
	onHostKey: (fingerprint: string) => boolean;
	/** PTY output. */
	onData: (bytes: Uint8Array) => void;
	/** Channel/transport errors. */
	onError?: (message: string) => void;
	/** Authentication and shell are ready. */
	onConnected?: () => void;
	/** The SSH channel closed. */
	onDone?: () => void;
}

export interface SshSession {
	/** The TCP stream, for connection-table cleanup. */
	stream: SshByteStream;
	/** Queue stdin; false means the 64-entry queue is full. */
	write(data: string | Uint8Array): boolean;
	/** Send a PTY window-change; rows first, then columns. */
	resize(rows: number, cols: number): void;
	/** Close the SSH channel and the TCP stream. */
	close(): void;
}

/**
 * Connect a Rust/russh shell over an already-open Tailscale TCP stream.
 *
 * Throws `Error("host key rejected")` when `onHostKey` returns false; the
 * rejected connection cannot be reused.
 */
export function connectSshRust(options: SshConnectOptions): Promise<SshSession>;
