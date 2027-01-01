import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { SkyRoomHost } from '../src/sessions/skyroom.js';

import type { ProcessResult, ProcessRunner, ProcessRunOptions } from '../src/process.js';

interface Call {
	command: string;
	args: readonly string[];
	options?: ProcessRunOptions;
}

const folders: string[] = [];
afterEach(async () => {
	await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
	delete process.env.DEVICEDOCK_TEST_SECRET;
});

async function createHost(answer: (call: Call) => Partial<ProcessResult> | Promise<Partial<ProcessResult>>) {
	const home = await mkdtemp(join(tmpdir(), 'devicedock-skyroom-'));
	folders.push(home);
	const checkout = join(home, 'checkout');
	await mkdir(join(checkout, 'build', 'bin'), { recursive: true });
	await writeFile(join(checkout, 'build', 'bin', 'skyroom'), '');
	const calls: Call[] = [];
	const processRunner: ProcessRunner = {
		async run(command, args, options) {
			const call = { command, args, options };
			calls.push(call);
			return { exitCode: 0, signal: null, stdout: '{}', stderr: '', ...(await answer(call)) };
		},
	};
	return { home, calls, host: new SkyRoomHost({ home, checkout, instance: 'test', processRunner }) };
}

const neverAborted = new AbortController().signal;

describe('SkyRoomHost', () => {
	test('starts an app confined, silent, out of sight and without this process variables', async () => {
		process.env.DEVICEDOCK_TEST_SECRET = 'secret';
		const { host, calls } = await createHost(() => ({ stdout: '{"pid":7,"log":"/log"}' }));
		const running = await host.launch({
			app: '/App.app',
			profile: 'a',
			ports: [],
			isFromMetro: true,
			signal: neverAborted,
		});
		expect(running).toEqual({ id: '7', pid: 7, log: '/log' });
		expect(calls[0]?.args).toEqual(
			expect.arrayContaining([
				'--detach',
				'--headless',
				'--mute',
				'--sandbox',
				'--profile',
				'devicedock-a',
				'/App.app',
			]),
		);
		expect(calls[0]?.options?.cleanEnv).toBe(true);
		expect(JSON.stringify(calls[0]?.options?.env)).not.toContain('secret');
	});

	test('reports what a script returned and why one failed', async () => {
		const { host } = await createHost(({ args }) =>
			args.at(-1) === ' bad()'
				? { exitCode: 1, stdout: '{"error":{"code":"script_failed","message":"bad is not defined"}}' }
				: { stdout: '{"value":3,"console":[]}' },
		);
		expect(await host.evaluate('7', '1 + 2')).toMatchObject({ ok: true, value: 3 });
		expect(await host.evaluate('7', 'bad()')).toMatchObject({ ok: false, error: 'bad is not defined' });
	});

	test('reads no apps while SkyRoom is not running, and says when it gives no answer', async () => {
		let stdout = '{"error":{"code":"not_running","message":"SkyRoom is not running"}}';
		const { host } = await createHost(() => ({ exitCode: 3, stdout, stderr: 'dyld: missing library' }));
		expect(await host.running()).toEqual(new Set());
		stdout = '';
		await expect(host.running()).rejects.toThrow('dyld: missing library');
	});

	test('unpacks an ipa once for copies that open together, and picks the scheme of the dev launcher', async () => {
		const { home, host, calls } = await createHost(async ({ command, args }) => {
			if (command === 'ditto') {
				const app = join(args[2] ?? '', 'Payload', 'Example.app');
				await mkdir(app, { recursive: true });
				await writeFile(join(app, 'Info.plist'), '');
			}
			if (args.includes('CFBundleURLTypes')) {
				return { stdout: '[{"CFBundleURLSchemes":["example"]},{"CFBundleURLSchemes":["exp+example"]}]' };
			}
			return { stdout: 'app.example\n' };
		});
		const ipa = join(home, 'Example.ipa');
		await writeFile(ipa, 'zip');
		const apps = await Promise.all([host.prepareApp(ipa), host.prepareApp(ipa)]);
		expect(apps[0]).toEqual(apps[1]);
		expect(apps[0]).toMatchObject({ bundleId: 'app.example', scheme: 'exp+example' });
		await host.prepareApp(ipa);
		expect(calls.filter(({ command }) => command === 'ditto')).toHaveLength(1);
	});
});
