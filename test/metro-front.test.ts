import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { BundleCompiler } from '../src/sessions/bundle-compiler.js';
import { MetroFront } from '../src/sessions/metro-front.js';

import type { ProcessRunner } from '../src/process.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function temporaryFolder(): Promise<string> {
	const folder = await mkdtemp(join(tmpdir(), 'devicedock-front-'));
	cleanups.push(() => rm(folder, { recursive: true, force: true }));
	return folder;
}

/** A project whose React Native brings a compiler, and a Metro server for it whose bundle can change. */
async function createProject() {
	const root = await temporaryFolder();
	const binaries = join(root, 'node_modules', 'react-native', 'sdks', 'hermesc');
	for (const platform of ['osx-bin', 'linux64-bin', 'win64-bin']) {
		await mkdir(join(binaries, platform), { recursive: true });
		await writeFile(join(binaries, platform, platform === 'win64-bin' ? 'hermesc.exe' : 'hermesc'), '');
	}
	await writeFile(join(root, 'node_modules', 'react-native', 'package.json'), '{"name":"react-native"}');

	const state = { source: 'first()', status: 200, requests: [] as string[], upgrades: [] as (string | undefined)[] };
	const metro: Server = createServer((request, response) => {
		state.requests.push(request.url ?? '');
		const { port } = metro.address() as AddressInfo;
		if (request.url === '/status') {
			response.writeHead(200, { 'x-react-native-project-root': encodeURI(root) }).end('packager-status:running');
		} else if (request.url === '/') {
			const host = `192.168.1.20:${port}`;
			response.writeHead(200, { 'content-type': 'application/json' });
			response.end(
				JSON.stringify({ launchAsset: { url: `http://${host}/index.bundle?platform=ios` }, extra: { hostUri: host } }),
			);
		} else if (request.url?.startsWith('/index.bundle')) response.writeHead(state.status).end(state.source);
		else response.writeHead(200, { 'content-type': 'image/png' }).end(`asset for ${request.headers.host}`);
	});
	metro.on('upgrade', (request, socket) => {
		state.upgrades.push(request.headers.host);
		socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
		socket.pipe(socket);
	});
	await new Promise<void>((resolve) => {
		metro.listen(0, '127.0.0.1', resolve);
	});
	cleanups.push(() => {
		metro.closeAllConnections();
		metro.close();
	});
	return { state, url: `http://127.0.0.1:${(metro.address() as AddressInfo).port}` };
}

/** Stands in for hermesc: its output is the input with a prefix. */
function createCompilerRunner(): ProcessRunner & { runs: number } {
	return {
		runs: 0,
		async run(_command, args) {
			this.runs += 1;
			const output = args[args.indexOf('-out') + 1] ?? '';
			await writeFile(output, `bytecode of ${await readFile(args.at(-1) ?? '', 'utf8')}`);
			return { exitCode: 0, signal: null, stdout: '', stderr: '' };
		},
	};
}

async function createFront(metro: string, compiler?: BundleCompiler): Promise<MetroFront> {
	const front = new MetroFront({ metro, platform: 'ios', compiler });
	await front.listen();
	cleanups.push(() => front.close());
	return front;
}

async function loadBundle(front: MetroFront): Promise<string> {
	const response = await fetch(`${front.url}/index.bundle?platform=ios`);
	return response.text();
}

const neverAborted = new AbortController().signal;

describe('MetroFront', () => {
	test('gives every copy the bytecode of one compilation, and compiles again after an edit', async () => {
		const { state, url } = await createProject();
		const runner = createCompilerRunner();
		const compiler = new BundleCompiler({ cacheDir: await temporaryFolder(), processRunner: runner });
		const fronts = await Promise.all([createFront(url, compiler), createFront(url, compiler)]);
		await Promise.all(fronts.map((front) => front.prepare(neverAborted)));

		expect(await Promise.all(fronts.map(loadBundle))).toEqual(['bytecode of first()', 'bytecode of first()']);
		expect(runner.runs).toBe(1);

		state.source = 'second()';
		expect(await Promise.all(fronts.map(loadBundle))).toEqual(['bytecode of second()', 'bytecode of second()']);
		expect(runner.runs).toBe(2);
	});

	test('puts its own address into the manifest and passes other requests through', async () => {
		const { url } = await createProject();
		const front = await createFront(url);
		const host = new URL(front.url).host;
		expect(await (await fetch(front.url)).json()).toEqual({
			launchAsset: { url: `http://${host}/index.bundle?platform=ios` },
			extra: { hostUri: host },
		});
		const asset = await fetch(`${front.url}/assets/icon.png`);
		expect(asset.headers.get('content-type')).toBe('image/png');
		expect(await asset.text()).toBe(`asset for ${new URL(url).host}`);
	});

	test('serves the source when compiling is off', async () => {
		const { url } = await createProject();
		const front = await createFront(url);
		await front.prepare(neverAborted);
		expect(await (await fetch(`${front.url}/index.bundle?platform=ios`)).text()).toBe('first()');
	});

	test('passes on the error of a bundle that Metro cannot build', async () => {
		const { state, url } = await createProject();
		const compiler = new BundleCompiler({ cacheDir: await temporaryFolder(), processRunner: createCompilerRunner() });
		const front = await createFront(url, compiler);
		await front.prepare(neverAborted);
		state.status = 500;
		state.source = '{"message":"SyntaxError"}';
		const response = await fetch(`${front.url}/index.bundle?platform=ios`);
		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({ message: 'SyntaxError' });
	});

	test('says that no Metro server answers', async () => {
		const front = await createFront('http://127.0.0.1:1');
		await expect(front.prepare(neverAborted)).rejects.toThrow('No Metro server at http://127.0.0.1:1');
	});

	test('tunnels WebSockets and knows from the one for Fast Refresh that the JavaScript runs', async () => {
		const { state, url } = await createProject();
		const front = await createFront(url);
		const { port } = new URL(front.url);
		const talk = async (path: string) => {
			const socket = connect(Number(port), '127.0.0.1');
			cleanups.push(() => {
				socket.destroy();
			});
			socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`);
			await new Promise((resolve) => {
				socket.once('data', resolve);
			});
			const echoed = new Promise<string>((resolve) => {
				socket.once('data', (data) => resolve(data.toString()));
			});
			socket.write('ping');
			return echoed;
		};
		let connected = false;
		const watching = (async () => {
			await front.connected;
			connected = true;
		})();
		expect(await talk('/message')).toBe('ping');
		expect(connected).toBe(false);
		expect(await talk('/hot')).toBe('ping');
		await watching;
		expect(state.upgrades).toEqual([new URL(url).host, new URL(url).host]);
	});
});

describe('BundleCompiler', () => {
	test('keeps the newest bundles only, and compiles on after a failure', async () => {
		const cacheDir = await temporaryFolder();
		const working = createCompilerRunner();
		const compiler = new BundleCompiler({
			cacheDir,
			processRunner: {
				run: async (command, args) =>
					command === 'broken'
						? { exitCode: 1, signal: null, stdout: '', stderr: 'invalid bundle' }
						: working.run(command, args),
			},
		});
		await expect(compiler.compile(Readable.from(['x']), 'broken')).rejects.toThrow('invalid bundle');
		for (let index = 0; index < 6; index += 1) {
			await compiler.compile(Readable.from([`bundle ${index}`]), 'hermesc');
		}
		const kept = await readdir(cacheDir);
		expect(kept).toHaveLength(4);
		expect(kept.every((name) => name.endsWith('.hbc'))).toBe(true);
	});
});
