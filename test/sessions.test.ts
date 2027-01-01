import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { JobQueue } from '../src/job-queue.js';
import { createBrokerServer } from '../src/server.js';
import { BundleCompiler } from '../src/sessions/bundle-compiler.js';
import { SessionClient } from '../src/sessions/client.js';
import { SessionManager } from '../src/sessions/manager.js';

import type { ProcessRunner } from '../src/process.js';
import type { AppHost } from '../src/sessions/host.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const noProcesses: ProcessRunner = { run: () => Promise.reject(new Error('No process may run in this test')) };

/** Apps that only exist as process IDs. Opening a URL does what an app's JavaScript does first. */
function createHost(options: { loadsJavaScript?: boolean; platform?: AppHost['platform'] } = {}) {
	const calls: string[] = [];
	const running = new Map<string, string>();
	const ports: number[][] = [];
	const extension = options.platform === 'android' ? '.apk' : '.app';
	let launches = 0;
	const host: AppHost = {
		platform: options.platform ?? 'ios',
		accepts: (path) => path.endsWith(extension),
		prepareApp: (app) => Promise.resolve({ app, bundleId: 'app.example', scheme: 'exp+example' }),
		launch({ profile, ports: wanted }) {
			launches += 1;
			const id = `${options.platform ?? 'ios'}-${launches}`;
			running.set(id, profile);
			ports.push([...wanted]);
			calls.push(`launch ${profile}`);
			return Promise.resolve({ id });
		},
		running: () => Promise.resolve(new Set(running.keys())),
		openMetro(_id, scheme, metro) {
			calls.push(`open ${scheme}`);
			const front = new URL(metro);
			if (options.loadsJavaScript !== false) {
				const socket = connect(Number(front.port), front.hostname);
				socket.on('error', () => {});
				socket.write('GET /hot HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
			}
			return Promise.resolve();
		},
		settle: () => Promise.resolve(),
		evaluate: (target, script) =>
			Promise.resolve({ ok: true, value: `${running.get(target)}: ${script}`, snapshot: 'screen' }),
		screenshot: () => Promise.resolve(),
		quit(target) {
			calls.push(`quit ${running.get(target)}`);
			running.delete(target);
			return Promise.resolve();
		},
		deleteProfile(_bundleId, profile) {
			calls.push(`delete ${profile}`);
			return Promise.resolve();
		},
		stop() {
			calls.push('stop');
			running.clear();
			return Promise.resolve();
		},
	};
	return { host, calls, running, ports };
}

async function createManager(hosts: AppHost | AppHost[], connectTimeoutMs?: number): Promise<SessionManager> {
	const folder = await mkdtemp(join(tmpdir(), 'devicedock-sessions-'));
	cleanups.push(() => rm(folder, { recursive: true, force: true }));
	const compiler = new BundleCompiler({ cacheDir: folder, processRunner: noProcesses });
	const manager = new SessionManager({ hosts: [hosts].flat(), compiler, screenshotRoot: folder, connectTimeoutMs });
	cleanups.push(() => manager.closeAll());
	return manager;
}

async function createMetro(): Promise<string> {
	const metro: Server = createServer((request, response) => {
		const { port } = metro.address() as AddressInfo;
		response.end(
			request.url === '/' ? JSON.stringify({ launchAsset: { url: `http://127.0.0.1:${port}/index.bundle` } }) : 'run()',
		);
	});
	metro.on('upgrade', (_request, socket) => socket.end());
	await new Promise<void>((resolve) => {
		metro.listen(0, '127.0.0.1', resolve);
	});
	cleanups.push(() => {
		metro.closeAllConnections();
		metro.close();
	});
	return `http://127.0.0.1:${(metro.address() as AddressInfo).port}`;
}

async function createBroker() {
	const manager = await createManager(createHost().host);
	const queue = new JobQueue([], { artifactRoot: tmpdir(), processRunner: noProcesses });
	const server = createBrokerServer(queue, { sessions: manager });
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', resolve);
	});
	cleanups.push(() => {
		server.closeAllConnections();
		server.close();
	});
	return (server.address() as AddressInfo).port;
}

describe('SessionManager', () => {
	test('runs several copies at once, each with data of its own', async () => {
		const { host, calls } = createHost();
		const manager = await createManager(host);
		const metro = await createMetro();
		await manager.open({ name: 'a', app: '/App.app', metro, compile: false });
		await manager.open({ name: 'b', app: '/App.app' });
		expect(await manager.get('a', 5_000)).toMatchObject({ status: 'ready', bundleId: 'app.example' });
		expect(await manager.get('b', 5_000)).toMatchObject({ status: 'ready' });
		expect(calls).toContain('open exp+example');
		const results = await Promise.all([manager.run('a', { script: 'x' }), manager.run('b', { script: 'y' })]);
		expect(results.map(({ value }) => value)).toEqual(['a: x', 'b: y']);
	});

	test('refuses a name in use, and takes it again once its app has exited', async () => {
		const { host, running } = createHost();
		const manager = await createManager(host);
		await manager.open({ name: 'a', app: '/App.app' });
		await expect(manager.open({ name: 'a', app: '/App.app' })).rejects.toMatchObject({ status: 409 });
		await manager.get('a', 5_000);
		running.clear();
		expect(await manager.list()).toMatchObject([{ name: 'a', status: 'exited' }]);
		await expect(manager.run('a', {})).rejects.toThrow("Session 'a' is exited");
		await manager.open({ name: 'a', app: '/App.app', fresh: true });
		expect(await manager.get('a', 5_000)).toMatchObject({ status: 'ready' });
	});

	test('gives each platform its own host, and ends one without the other', async () => {
		const ios = createHost();
		const android = createHost({ platform: 'android' });
		const manager = await createManager([ios.host, android.host]);
		const metro = await createMetro();
		await manager.open({ name: 'a', app: '/App.app' });
		await manager.open({ name: 'b', app: '/App.apk', metro, compile: false, ports: [3_000] });
		expect(await manager.get('a', 5_000)).toMatchObject({ status: 'ready', platform: 'ios' });
		expect(await manager.get('b', 5_000)).toMatchObject({ status: 'ready', platform: 'android' });
		expect(android.ports).toEqual([[expect.any(Number), 3_000]]);
		await manager.close('a');
		expect(ios.calls.at(-1)).toBe('stop');
		expect(android.calls).not.toContain('quit b');
		expect(await manager.run('b', { script: 'x' })).toMatchObject({ value: 'b: x' });
		await expect(manager.open({ name: 'c', app: '/App.txt' })).rejects.toMatchObject({ status: 400 });
	});

	test('opens nothing any more once it is ending', async () => {
		const manager = await createManager(createHost().host);
		const closing = manager.closeAll();
		await expect(manager.open({ name: 'a', app: '/App.app' })).rejects.toThrow('is stopping');
		await closing;
	});

	test('ends the host with the last copy, and starts it for the next one', async () => {
		const { host, calls } = createHost();
		const manager = await createManager(host);
		for (const name of ['a', 'b']) {
			await manager.open({ name, app: '/App.app' });
			await manager.get(name, 5_000);
		}
		await manager.close('a');
		expect(calls.filter((call) => call === 'stop')).toHaveLength(1);
		await manager.close('b');
		await manager.open({ name: 'c', app: '/App.app' });
		await manager.get('c', 5_000);
		expect(calls.slice(-4)).toEqual(['quit a', 'quit b', 'stop', 'launch c']);
	});

	test('fails with the reason and quits the app when Metro is not there', async () => {
		const { host, calls, running } = createHost();
		const manager = await createManager(host);
		await manager.open({ name: 'a', app: '/App.app', metro: 'http://127.0.0.1:1' });
		expect(await manager.get('a', 5_000)).toMatchObject({
			status: 'failed',
			error: 'No Metro server at http://127.0.0.1:1',
		});
		expect(running.size).toBe(0);
		await manager.open({ name: 'b', app: '/App.app' });
		await manager.get('b', 5_000);
		await manager.close('b');
		expect(calls.at(-1)).toBe('stop');
	});

	test('fails with the screen when the JavaScript never runs', async () => {
		const { host } = createHost({ loadsJavaScript: false });
		const manager = await createManager(host, 50);
		await manager.open({ name: 'a', app: '/App.app', metro: await createMetro(), compile: false });
		const session = await manager.get('a', 5_000);
		expect(session.status).toBe('failed');
		expect(session.error).toContain('Its screen:\nscreen');
	});

	test('can be closed while it opens', async () => {
		const { host, running } = createHost({ loadsJavaScript: false });
		const manager = await createManager(host);
		await manager.open({ name: 'a', app: '/App.app', metro: await createMetro(), compile: false });
		await manager.close('a');
		expect(await manager.list()).toEqual([]);
		expect(running.size).toBe(0);
	});
});

describe('session routes', () => {
	test('the client opens, uses and closes a session', async () => {
		const client = new SessionClient({ port: await createBroker() });
		await client.open({ name: 'a', app: '/App.app' });
		expect(await client.get('a', 5_000)).toMatchObject({ status: 'ready' });
		expect(await client.run('a', { script: '1' })).toMatchObject({ ok: true, value: 'a: 1' });
		await client.close('a');
		expect(await client.list()).toEqual([]);
		await expect(client.get('a')).rejects.toMatchObject({ status: 404 });
	});

	test('the client says when no broker runs', async () => {
		const client = new SessionClient({ port: 1 });
		expect(await client.list()).toEqual([]);
		await expect(client.run('a', {})).rejects.toThrow('DeviceDock is not running');
		await expect(client.open({ name: 'a', app: '/App.app' })).rejects.toThrow('No DeviceDock broker on port 1');
	});

	test('a web page cannot use the broker', async () => {
		const url = `http://127.0.0.1:${await createBroker()}/sessions`;
		expect((await fetch(url)).status).toBe(200);
		expect((await fetch(url, { headers: { origin: 'https://example.com' } })).status).toBe(403);
		expect((await fetch(url, { headers: { host: 'example.com' } })).status).toBe(403);
	});

	test('a name or path that could mean something else is refused', async () => {
		const url = `http://127.0.0.1:${await createBroker()}/sessions`;
		for (const body of [
			{ name: '--all', app: '/App.app' },
			{ name: 'a', app: 'App.app' },
			{ name: 'a', app: '/A.app', metro: 'file:///x' },
		]) {
			expect((await fetch(url, { method: 'POST', body: JSON.stringify(body) })).status).toBe(400);
		}
	});
});
