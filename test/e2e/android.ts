/** Drives two copies of a small app at once in a real emulator, through the built command. Run `bun run build` first. */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { assertSuccessful } from '../../src/adapters/types.js';
import { ChildProcessRunner } from '../../src/process.js';
import { findSdk } from '../../src/sessions/android/sdk.js';
import { SessionClient } from '../../src/sessions/client.js';

const PORT = 47_940;
const NAMES = ['alice', 'bob-2'];
const runner = new ChildProcessRunner();
const folder = await mkdtemp(join(tmpdir(), 'devicedock-e2e-'));
process.env.DEVICEDOCK_PORT = String(PORT);

const cli = fileURLToPath(new URL('../../dist/src/cli.js', import.meta.url));
const client = new SessionClient({ port: PORT });

async function buildApp(): Promise<string> {
	const sdk = await findSdk(runner);
	const source = fileURLToPath(new URL('app/', import.meta.url));
	const apk = join(folder, 'example.apk');
	const classes = join(folder, 'classes');
	await mkdir(classes);
	const run = async (command: string, args: string[]) => {
		assertSuccessful(await runner.run(command, args, { env: sdk.env, cwd: folder }), command);
	};
	const aapt2 = sdk.zipalign.replace('zipalign', 'aapt2');
	await run(aapt2, ['link', '-o', apk, '--manifest', join(source, 'AndroidManifest.xml'), '-I', sdk.androidJar]);
	await run(sdk.javac, ['--release', '17', '-cp', sdk.androidJar, '-d', classes, join(source, 'MainActivity.java')]);
	await run(sdk.jar, ['--create', '--file', 'classes.jar', '-C', 'classes', '.']);
	const d8 = ['-cp', sdk.d8Jar, 'com.android.tools.r8.D8', '--min-api', '26', '--lib', sdk.androidJar];
	await run(sdk.java, [...d8, '--output', folder, 'classes.jar']);
	await run(sdk.jar, ['--update', '--file', apk, '-C', folder, 'classes.dex']);
	return apk;
}

/** Through the command, as it runs for users: on Node, which confines scripts. */
async function open(app: string): Promise<void> {
	const started = Date.now();
	await Promise.all(
		NAMES.map(async (name) => {
			assertSuccessful(await runner.run('node', [cli, 'open', name, '--app', app]), `Opening ${name}`);
			console.log(`${name} is ready after ${Math.round((Date.now() - started) / 1_000)} s`);
		}),
	);
}

async function run(name: string, script: string): Promise<unknown> {
	// Shared CI machines without a graphics card can take far longer than a script waits by default.
	const result = await client.run(name, { script: `app.setDefaultTimeout(30_000); ${script}` });
	if (!result.ok) throw new Error(`${name}: ${result.error}\n${result.snapshot}`);
	return result.value;
}

/** What Android did is the only way to tell why a check failed on a machine that is gone afterwards. */
async function keepAndroidLog(): Promise<void> {
	const state = join(homedir(), '.devicedock', 'android', `state-${PORT}`);
	const { port, adbPort } = JSON.parse(await readFile(join(state, 'emulator.json'), 'utf8')) as {
		port: number;
		adbPort: number;
	};
	const { adb } = await findSdk(runner);
	const logcat = spawn(
		adb,
		['-s', `emulator-${port}`, 'logcat', '-d', '-b', 'events,system,main,crash', '-v', 'time'],
		{
			env: { ...process.env, ANDROID_ADB_SERVER_PORT: String(adbPort) },
			stdio: ['ignore', 'pipe', 'inherit'],
		},
	);
	await writeFile(join(state, 'logs', 'android.log'), logcat.stdout);
}

try {
	const app = await buildApp();
	await open(app);
	await Promise.all(
		NAMES.map(async (name) => {
			await run(
				name,
				`await app.getByRole('textbox').fill('${name}');
				await app.getByRole('button', { name: 'save' }).tap();
				await expect(app.getByText('Saved:')).toHaveText('Saved: ${name}');`,
			);
		}),
	);
	console.log(await run('alice', 'return app.snapshot()'));
	const { path } = await client.screenshot('bob-2');
	if ((await readFile(path)).toString('latin1', 1, 4) !== 'PNG') throw new Error('The screenshot is no picture');
	const files = `const fs = await import('node:fs'); return fs.readdirSync('.').length`;
	const attempt = await client.run('alice', { script: files });
	if (attempt.ok) throw new Error('A script could read files');

	await keepAndroidLog();
	const stopping = Date.now();
	await client.shutdown();
	console.log(`Stopped after ${Math.round((Date.now() - stopping) / 1_000)} s`);
	await open(app);
	for (const name of NAMES) {
		await run(name, `await expect(app.getByText('Saved:')).toHaveText('Saved: ${name}')`);
	}
	console.log('Both kept their data');
} catch (error) {
	await keepAndroidLog();
	throw error;
} finally {
	await client.shutdown();
	await rm(folder, { recursive: true, force: true });
}
