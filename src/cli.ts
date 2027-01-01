#!/usr/bin/env node
import { once } from 'node:events';
import { copyFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { text } from 'node:stream/consumers';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { z } from 'zod';

import { loadAdapters } from './config.js';
import { JobQueue } from './job-queue.js';
import { runBrokerMcp } from './mcp.js';
import { ChildProcessRunner } from './process.js';
import { createBrokerServer, ensureArtifactRoot } from './server.js';
import { AndroidHost } from './sessions/android/host.js';
import { BundleCompiler } from './sessions/bundle-compiler.js';
import { SessionClient, spawnBroker } from './sessions/client.js';
import { SessionManager } from './sessions/manager.js';
import { SkyRoomHost } from './sessions/skyroom.js';
import { sessionRequestSchema, type ScriptResult, type Session } from './sessions/types.js';

const USAGE = `devicedock [serve]                     run the broker
devicedock --mcp                       run as an MCP server for an agent
devicedock setup                       download and build what iOS copies need, once
devicedock setup android               check that the Android SDK has what Android copies need

Copies of an app, side by side, for iOS without a simulator and for Android in one emulator:
devicedock open <name> --app <path>    open one; --metro <url>, --port <n> (Android, repeatable),
                                       --device <type>, --fresh, --no-compile
devicedock run <name> <script>         run JavaScript in it; --snapshot, or - to read the script from stdin
devicedock snapshot <name>             print its screen as text
devicedock screenshot <name>           save its screen; -o <file.png>
devicedock list                        the open copies
devicedock close <name>                close one; its data stays
devicedock stop                        end the broker and every copy

--config <file> adds adapters. DEVICEDOCK_PORT, DEVICEDOCK_ARTIFACT_ROOT, DEVICEDOCK_SKYROOM,
DEVICEDOCK_ANDROID_MEMORY (MB) and DEVICEDOCK_ANDROID_GPU change the defaults.`;

const home = join(homedir(), '.devicedock');
const port = Number(process.env.DEVICEDOCK_PORT ?? 47_831);
const artifactRoot = process.env.DEVICEDOCK_ARTIFACT_ROOT ?? join(home, 'artifacts');
const processRunner = new ChildProcessRunner();

const { values, positionals } = parseArgs({
	allowPositionals: true,
	allowNegative: true,
	options: {
		app: { type: 'string' },
		compile: { type: 'boolean' },
		config: { type: 'string' },
		device: { type: 'string' },
		fresh: { type: 'boolean' },
		help: { type: 'boolean', short: 'h' },
		mcp: { type: 'boolean' },
		metro: { type: 'string' },
		output: { type: 'string', short: 'o' },
		port: { type: 'string', multiple: true },
		snapshot: { type: 'boolean' },
	},
});
const [command = 'serve', name = '', script = ''] = positionals;
const client = new SessionClient({
	port,
	startBroker: () => spawnBroker(fileURLToPath(import.meta.url), join(home, 'broker.log')),
});

const commands: Record<string, () => Promise<void>> = {
	serve,
	async setup() {
		if (name === 'android') {
			console.log(`Android copies are ready to run on ${await createAndroidHost().setup()}`);
			return;
		}
		if (name && name !== 'ios') throw new Error(`Setup is for 'ios' or 'android', not '${name}'`);
		console.log(`SkyRoom is ready in ${await createIosHost().setup((step) => console.log(step))}`);
	},
	async open() {
		const request = sessionRequestSchema.parse({
			name,
			app: values.app === undefined ? undefined : resolve(values.app),
			metro: values.metro,
			device: values.device,
			ports: values.port?.map(Number),
			fresh: values.fresh,
			compile: values.compile,
		});
		let session = await client.open(request);
		let step: string | undefined;
		while (session.status === 'opening') {
			if (session.step !== step) console.error(session.step);
			step = session.step;
			session = await client.get(name, 2_000);
		}
		if (session.status !== 'ready') throw new Error(session.error ?? `Session '${name}' is ${session.status}`);
		console.log(describe(session));
	},
	async run() {
		const source = script === '-' ? await text(process.stdin) : script;
		printResult(await client.run(name, { script: source, snapshot: values.snapshot }));
	},
	async snapshot() {
		printResult(await client.run(name, { snapshot: true }));
	},
	async screenshot() {
		const { path } = await client.screenshot(name);
		if (values.output) await copyFile(path, values.output);
		console.log(values.output ? resolve(values.output) : path);
	},
	async list() {
		const sessions = await client.list();
		console.log(sessions.length === 0 ? 'No open copies' : sessions.map(describe).join('\n'));
	},
	async close() {
		await client.close(name);
		console.log(`Closed ${name}`);
	},
	async stop() {
		console.log((await client.shutdown()) ? 'Stopped' : 'DeviceDock is not running');
	},
};

const selected = values.mcp ? runMcp : commands[command];
if (values.help || !selected) {
	console.log(USAGE);
	process.exitCode = values.help ? 0 : 2;
} else {
	try {
		await selected();
	} catch (error) {
		if (error instanceof z.ZodError) console.error(z.prettifyError(error));
		else console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
}

function createAndroidHost(): AndroidHost {
	const memory = process.env.DEVICEDOCK_ANDROID_MEMORY;
	return new AndroidHost({
		home,
		processRunner,
		instance: String(port),
		memory: memory ? Number(memory) : undefined,
		gpu: process.env.DEVICEDOCK_ANDROID_GPU,
	});
}

function createIosHost(): SkyRoomHost {
	return new SkyRoomHost({
		home,
		processRunner,
		instance: String(port),
		checkout: process.env.DEVICEDOCK_SKYROOM,
	});
}

async function createQueue(): Promise<JobQueue> {
	await ensureArtifactRoot(artifactRoot);
	return new JobQueue(await loadAdapters(values.config), { artifactRoot, processRunner });
}

async function runMcp(): Promise<void> {
	await runBrokerMcp(await createQueue(), client);
}

async function serve(): Promise<void> {
	const sessions = new SessionManager({
		hosts: [createIosHost(), createAndroidHost()],
		compiler: new BundleCompiler({ cacheDir: join(home, 'bundles'), processRunner }),
		screenshotRoot: join(artifactRoot, 'sessions'),
	});
	const ended = new AbortController();
	const end = () => ended.abort();
	const server = createBrokerServer(await createQueue(), { sessions, onShutdown: end });
	process.once('SIGINT', end);
	process.once('SIGTERM', end);
	server.listen(port, '127.0.0.1');
	await once(server, 'listening');
	console.log(`devicedock listening on http://127.0.0.1:${port}`);
	console.log(`artifacts stored in ${artifactRoot}`);
	await once(ended.signal, 'abort');
	await sessions.closeAll();
	server.close();
	process.exit(0);
}

function describe(session: Session): string {
	return [session.name, session.step ?? session.status, session.bundleId, session.metro, session.error]
		.filter(Boolean)
		.join('  ');
}

function printResult(result: ScriptResult): void {
	if (Array.isArray(result.console)) for (const line of result.console) console.log(plain(line));
	if (result.value !== undefined && result.value !== null) console.log(plain(result.value));
	if (result.snapshot) console.log(result.snapshot);
	if (result.ok) return;
	console.error(result.error);
	process.exitCode = 1;
}

function plain(value: unknown): string {
	return typeof value === 'string' ? value : JSON.stringify(value);
}
