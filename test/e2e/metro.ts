/** Compiles the bundle of a new Expo app with the app's own compiler: `bun test/e2e/metro.ts <project folder>`. */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';

import { ChildProcessRunner } from '../../src/process.js';
import { BundleCompiler } from '../../src/sessions/bundle-compiler.js';
import { MetroFront } from '../../src/sessions/metro-front.js';

const METRO = 'http://127.0.0.1:48190';
/** How a file of Hermes bytecode starts. */
const BYTECODE = 'c61fbc03';

const project = resolve(process.argv[2] ?? '.');
const cli = createRequire(join(project, 'package.json')).resolve('expo/bin/cli');
const cacheDir = await mkdtemp(join(tmpdir(), 'devicedock-e2e-'));
const metro = spawn('node', [cli, 'start', '--port', new URL(METRO).port], {
	cwd: project,
	env: { ...process.env, CI: '1' },
	stdio: ['ignore', 'inherit', 'inherit'],
});
const front = new MetroFront({
	metro: METRO,
	platform: 'android',
	compiler: new BundleCompiler({ cacheDir, processRunner: new ChildProcessRunner() }),
});

async function isReady(): Promise<boolean> {
	try {
		return (await fetch(`${METRO}/status`)).ok;
	} catch {
		return false;
	}
}

try {
	const deadline = Date.now() + 60_000;
	while (!(await isReady())) {
		if (Date.now() > deadline || metro.exitCode !== null) throw new Error("Metro didn't start");
		await delay(500);
	}
	await front.listen();
	await front.prepare(AbortSignal.timeout(300_000));
	const manifest = (await (await fetch(front.url, { headers: { 'expo-platform': 'android' } })).json()) as {
		launchAsset: { url: string };
	};
	const bundle = new Uint8Array(await (await fetch(manifest.launchAsset.url)).arrayBuffer());
	if (bundle.subarray(0, 4).toHex() !== BYTECODE) throw new Error('The app would get no bytecode');
	console.log(`The app gets ${bundle.length} bytes of bytecode from ${new URL(manifest.launchAsset.url).host}`);
} finally {
	await front.close();
	metro.kill();
	await rm(cacheDir, { recursive: true, force: true });
}
