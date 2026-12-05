// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const tag = `v${pkg.version}`;
const tarball = `${pkg.name}-${pkg.version}.tgz`;
const assets = [
	tarball,
	"tailscale_ssh.js",
	"tailscale_ssh.d.ts",
	"tailscale_ssh_bg.wasm",
	"tailscale_ssh_bg.wasm.br",
	"tailscale_ssh_bg.wasm.gz",
	"SHA256SUMS",
];

function run(command, args, options = {}) {
	execFileSync(command, args, { cwd: root, stdio: "inherit", ...options });
}

function capture(command, args) {
	return execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();
}

if (capture("git", ["status", "--porcelain"]) !== "") {
	throw new Error("release: working tree is dirty; commit or discard changes first");
}

run("npm", ["run", "build"]);
run("npm", ["run", "check"]);

if (capture("git", ["status", "--porcelain"]) !== "") {
	throw new Error("release: build changed tracked files; commit dist before releasing");
}

const temp = await mkdtemp(join(tmpdir(), "ssh-rs-release-"));
try {
	run("npm", ["pack", "--ignore-scripts", "--pack-destination", temp]);

	const packed = join(temp, tarball);
	const info = await stat(packed).catch(() => null);
	if (!info?.isFile() || info.size === 0) {
		throw new Error(`release: npm pack did not produce ${tarball}`);
	}

	const files = [];
	for (const name of assets.slice(1, 6)) {
		const source = name.startsWith("tailscale_") ? join(root, "dist", name) : join(temp, name);
		const destination = join(temp, name);
		if (source !== destination) await writeFile(destination, await readFile(source));
		files.push(destination);
	}
	files.unshift(packed);

	const hashes = [];
	for (const file of files) {
		const digest = createHash("sha256")
			.update(await readFile(file))
			.digest("hex");
		hashes.push(`${digest}  ${file.slice(temp.length + 1)}`);
	}
	const checksums = join(temp, "SHA256SUMS");
	await writeFile(checksums, `${hashes.join("\n")}\n`);

	const notes = [
		`ssh-rs ${tag}: browser SSH over WebAssembly.`,
		"",
		`Install the compiled npm tarball with \`npm install ./${tarball}\`.`,
		"Use `tailscale_ssh_bg.wasm` directly, or the pre-compressed `.br`/`.gz` copies.",
		"",
		"Artifacts are listed in `SHA256SUMS`.",
	].join("\n");
	const upload = [...files, checksums];

	const existing = (() => {
		try {
			capture("gh", ["release", "view", tag, "--json", "tagName"]);
			return true;
		} catch {
			return false;
		}
	})();
	if (existing) {
		run("gh", ["release", "upload", tag, ...upload, "--clobber"]);
	} else {
		run("gh", [
			"release",
			"create",
			tag,
			...upload,
			"--target",
			"main",
			"--title",
			`ssh-rs ${tag}`,
			"--notes",
			notes,
			"--latest",
		]);
	}
	console.log(`release: https://github.com/image72/ssh-rs/releases/tag/${tag}`);
} finally {
	await rm(temp, { recursive: true, force: true });
}
