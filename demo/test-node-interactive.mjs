// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors
//
// Interactive Node SSH demo with a TUI: status header, scrolling PTY
// transcript, live memory + latency readout, and a command bar. Keystrokes go
// straight to the remote shell; Ctrl+O toggles the local command bar.
//
//   SSH_HOST=100.81.0.11 SSH_USER=me SSH_PASSWORD=… node test-node-interactive.mjs

import { connect } from "node:net";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import blessed from "blessed";
import { connectSshRust } from "ssh-rs";

const host = process.env.SSH_HOST ?? "127.0.0.1";
const port = Number(process.env.SSH_PORT ?? 22);
const username = process.env.SSH_USER ?? process.env.USER;
const password = process.env.SSH_PASSWORD;
const privateKeyPath = process.env.SSH_PRIVATE_KEY_PATH;
if (!password && !privateKeyPath) {
	throw new Error("set SSH_PASSWORD or SSH_PRIVATE_KEY_PATH");
}
const privateKey = privateKeyPath
	? await readFile(resolve(privateKeyPath.replace(/^~(?=$|\/)/, homedir())), "utf8")
	: undefined;
const privateKeyPassphrase = process.env.SSH_PRIVATE_KEY_PASSPHRASE;
const connectTimeoutMs = Number(process.env.SSH_TIMEOUT_MS ?? 20000);
const MEM_INTERVAL_MS = Number(process.env.SSH_MEM_INTERVAL_MS ?? 1000);

const socket = connect({ host, port, noDelay: true });
await new Promise((resolve, reject) => {
	socket.once("connect", resolve);
	socket.once("error", reject);
});

const tcp = {
	onTcpData: null,
	onEnd: null,
	onClose: null,
	write: (data) => socket.write(data),
	close: () => socket.end(),
};
socket.on("data", (chunk) => tcp.onTcpData?.(new Uint8Array(chunk)));
socket.on("end", () => tcp.onEnd?.());
socket.on("close", () => tcp.onClose?.());

function bareFingerprint(fingerprint) {
	return fingerprint.replace(/\s+\S+$/, "");
}

const trustedHostKeys = new Set(
	process.env.SSH_HOST_KEY?.trim() ? [process.env.SSH_HOST_KEY.trim()] : [],
);
let lastRejectedKey = null;
let pinnedHostKey = "";

function checkHostKey(fingerprint, algorithm) {
	const bare = bareFingerprint(fingerprint);
	lastRejectedKey = { fingerprint: bare, algorithm };
	return trustedHostKeys.has(bare);
}

function promptHostKey() {
	const { fingerprint, algorithm } = lastRejectedKey;
	return new Promise((resolve) => {
		const rl = createInterface({ input: process.stdin, output: process.stderr });
		rl.question(`Trust host key ${fingerprint} (${algorithm})? [y/N] `, (answer) => {
			rl.close();
			resolve(["y", "yes"].includes(answer.trim().toLowerCase()));
		});
		rl.once("close", () => resolve(false));
	});
}

if (process.env.SSH_TRUST_HOST_KEY === "1") trustedHostKeys.add("*");

// --- TUI ---

const screen = blessed.screen({
	smartCSR: true,
	title: `ssh-rs · ${username}@${host}:${port}`,
	fullUnicode: true,
});

const header = blessed.box({
	top: 0,
	left: 0,
	width: "100%",
	height: 1,
	tags: true,
	style: { fg: "white", bg: "blue" },
});

const transcript = blessed.log({
	top: 1,
	left: 0,
	width: "100%",
	bottom: 3,
	scrollable: true,
	alwaysScroll: true,
	scrollbar: { ch: " ", style: { bg: "blue" } },
	mouse: true,
	tags: true,
});

const statsBar = blessed.box({
	bottom: 2,
	left: 0,
	width: "100%",
	height: 1,
	tags: true,
	style: { fg: "grey", bg: "black" },
});

const helpBar = blessed.box({
	bottom: 1,
	left: 0,
	width: "100%",
	height: 1,
	tags: true,
	style: { fg: "cyan" },
	content:
		" {bold}Ctrl+O{/bold} command bar · {bold}Ctrl+C{/bold} quit · keys go to the remote shell",
});

const commandBar = blessed.textbox({
	bottom: 0,
	left: 0,
	width: "100%",
	height: 1,
	style: { fg: "white", bg: "black" },
});

screen.append(header);
screen.append(transcript);
screen.append(statsBar);
screen.append(helpBar);
screen.append(commandBar);
commandBar.hide();
// Make the transcript focusable without its own key handling so keys reach
// the screen/element keypress listeners and pass through to the shell.
transcript.keyable = true;
transcript.keys = false;
transcript.focus();

const decoder = new TextDecoder();
let session = null;
let memTimer = null;
let exiting = false;
let latencyMs = null;
let pendingPing = null; // { token, sentAt } awaiting echo

function fmtBytes(bytes) {
	const units = ["B", "K", "M", "G"];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return value.toFixed(unit ? 1 : 0) + units[unit];
}

function renderHeader(state) {
	header.setContent(
		` ssh-rs {bold}${username}@${host}:${port}{/bold} │ ${state} │ ${pinnedHostKey || "host key —"}`,
	);
	screen.render();
}

function renderStats() {
	const m = process.memoryUsage();
	const lat = latencyMs === null ? "rtt —" : `rtt ${latencyMs.toFixed(0)} ms`;
	statsBar.setContent(
		` mem rss ${fmtBytes(m.rss)} · heap ${fmtBytes(m.heapUsed)} · ext ${fmtBytes(m.external)} · buffers ${fmtBytes(m.arrayBuffers)} │ ${lat}`,
	);
	screen.render();
}

function startMemTimer() {
	renderStats();
	memTimer = setInterval(renderStats, MEM_INTERVAL_MS);
}

function fit() {
	if (!session) return;
	const cols = Math.max(1, screen.width);
	const rows = Math.max(1, screen.height - 4); // header + 2 bars + command bar
	session.resize(rows, cols);
}

async function shutdown(code) {
	if (exiting) return;
	exiting = true;
	clearInterval(memTimer);
	try {
		await session?.close();
	} catch {
		// Teardown already finished.
	}
	socket.end();
	screen.destroy();
	process.exit(code);
}

function showTranscriptNote(text) {
	transcript.log(`{yellow-fg}${text}{/}`);
	screen.render();
}

function runCommand(line) {
	const [command, ...rest] = line.trim().split(/\s+/);
	switch (command) {
		case "help":
			showTranscriptNote("commands: help mem resize clear ping quit — run in the command bar (Ctrl+O)");
			break;
		case "mem":
			renderStats();
			showTranscriptNote(statsBar.content.trim());
			break;
		case "resize":
			fit();
			showTranscriptNote("resized to terminal");
			break;
		case "clear":
			transcript.setContent("");
			screen.render();
			break;
		case "ping": {
			if (!session || pendingPing) {
				showTranscriptNote(pendingPing ? "ping already in flight" : "not connected");
				break;
			}
			const token = `__PING_${Date.now()}__`;
			pendingPing = { token, sentAt: performance.now() };
			session.write(`echo ${token}\n`);
			break;
		}
		case "quit":
		case "exit":
			void shutdown(0);
			break;
		default:
			showTranscriptNote(`unknown command "${command}" — try help`);
			break;
	}
}

function enterCommandMode() {
	commandBar.setValue("/");
	commandBar.show();
	screen.render();
	// readInput owns focus and restores the previous focus (transcript) when
	// it finishes; calling focus() here would start a second readInput that
	// swallows this callback.
	commandBar.readInput((_, value) => {
		exitCommandMode();
		const line = (value ?? "").trim();
		if (line.startsWith("/")) runCommand(line.slice(1));
	});
}

function exitCommandMode() {
	commandBar.hide();
	commandBar.setValue("");
	transcript.focus();
	screen.render();
}

// --- remote session ---

async function connectOnce() {
	try {
		renderHeader("connecting");
		const cols = Math.max(1, screen.width);
		const rows = Math.max(1, screen.height - 4);
		return await connectSshRust({
			tcp,
			username,
			password,
			privateKey,
			privateKeyPassphrase,
			cols,
			rows,
			connectTimeoutMs,
			onHostKey: (fingerprint, algorithm) =>
				trustedHostKeys.has("*") || checkHostKey(fingerprint, algorithm),
			onData: (bytes) => {
				const text = decoder.decode(bytes, { stream: true });
				transcript.add(text);
				if (pendingPing && text.includes(pendingPing.token)) {
					latencyMs = performance.now() - pendingPing.sentAt;
					pendingPing = null;
					renderStats();
				}
			},
			onError: (message) => showTranscriptNote(`ssh: ${message}`),
			onConnected: () => {
				renderHeader("shell");
				showTranscriptNote("connected — type below; Ctrl+O for the command bar");
			},
			onDone: () => {
				renderHeader("disconnected");
				showTranscriptNote("[session ended]");
				void shutdown(0);
			},
		});
	} catch (error) {
		if (!/host key rejected/.test(error?.message ?? "")) throw error;
		if (trustedHostKeys.has("*") || !lastRejectedKey) throw error;
		screen.destroy();
		const trusted = await promptHostKey();
		if (!trusted) throw error;
		trustedHostKeys.add(lastRejectedKey.fingerprint);
		pinnedHostKey = lastRejectedKey.fingerprint;
		return connectOnce();
	}
}

// Keys go to the remote shell by default; Ctrl+O opens the command bar.
screen.key(["C-c"], () => void shutdown(0));
screen.key(["C-o"], () => {
	if (commandBar.visible) return;
	enterCommandMode();
});

// name -> ANSI when blessed reports no printable char / raw sequence.
const KEY_SEQS = {
	return: "\r",
	enter: "\r",
	backspace: "\x7f",
	delete: "\x1b[3~",
	tab: "\t",
	up: "\x1b[A",
	down: "\x1b[B",
	right: "\x1b[C",
	left: "\x1b[D",
	home: "\x1b[H",
	end: "\x1b[F",
	pageup: "\x1b[5~",
	pagedown: "\x1b[6~",
};

function handleShellKey(ch, key) {
	if (commandBar.visible || !session || !key) return;
	if (key.full === "C-c" || key.full === "C-o") return;
	// Prefer the raw bytes the terminal sent; fall back to the printable char,
	// then to a translated name. This covers both normal and application (SS3)
	// arrow modes and passes control bytes (Tab, Enter, Ctrl+*) verbatim.
	const data = key.sequence ?? ch ?? KEY_SEQS[key.name];
	if (data) session.write(data);
}

// One listener only: the screen sees every key before the focused widget.
screen.on("keypress", handleShellKey);
screen.on("resize", fit);

renderHeader("connecting");
screen.render();

session = await connectOnce();
fit();
startMemTimer();
screen.render();
