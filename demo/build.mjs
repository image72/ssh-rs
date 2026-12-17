// SPDX-License-Identifier: MIT
// Copyright (C) 2026 ssh-rs contributors
//
// Build the browser demo: verify the prebuilt ssh-rs wasm in the repository
// root dist/, bundle the page with esbuild, and copy the engine artifacts.
// ssh-rs is the parent repository, so its dist/ lives one directory up.
// Rebuilding the engine lives in the repository root (npm run build).

import { existsSync } from "node:fs";
import { copyFile, mkdir, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "dist");
const rustDist = join(here, "..", "dist");

// 1. Verify the prebuilt wasm artifacts the demo needs to serve.
for (const file of ["ssh_bg.wasm", "ssh_bg.wasm.br", "ssh_bg.wasm.gz"]) {
	try {
		const info = await stat(join(rustDist, file));
		if (!info.isFile() || info.size === 0) throw new Error("empty");
		console.log(`ok ${file} (${info.size} bytes)`);
	} catch {
		console.error(`missing ${join(rustDist, file)}; run: npm run build`);
		process.exitCode = 1;
	}
}

// 2. Bundle the page.
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await build({
	entryPoints: [join(here, "main.js")],
	bundle: true,
	format: "esm",
	platform: "browser",
	target: ["es2022"],
	outdir: out,
	sourcemap: true,
	minify: false,
	logLevel: "info",
});

// 3. Copy the page shell and the engine artifacts.
await copyFile(join(here, "index.html"), join(out, "index.html"));
await copyFile(join(rustDist, "ssh_bg.wasm"), join(out, "ssh_bg.wasm"));
for (const file of ["ssh_bg.wasm.br", "ssh_bg.wasm.gz"]) {
	if (existsSync(join(rustDist, file))) await copyFile(join(rustDist, file), join(out, file));
}
console.log(`built ${out}`);
