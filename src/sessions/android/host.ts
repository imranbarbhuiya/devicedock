import { Buffer } from 'node:buffer';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { ApkCopies, type UnpackedApk } from './copies.js';
import { DEFAULT_SCREEN, Emulator, POINTS_PER_INCH, type RunningEmulator } from './emulator.js';

import { assertSuccessful } from '../../adapters/types.js';
import { exists } from '../files.js';
import { developmentScheme, launcherUrl } from '../host.js';

import type { ProcessRunner } from '../../process.js';
import type { AppHost, LaunchOptions, PreparedApp, RunningApp } from '../host.js';
import type { ScriptResult } from '../types.js';
import type { ScriptJob } from './script-main.js';

const START_TIMEOUT_MS = 20_000;
const OVERLAYS_TIMEOUT_MS = 120_000;

/** Expo's welcome sheet, its menu and its floating button would cover the app. */
const DEV_MENU_OFF = '&disableOnboarding=1&__expo_disable_fab=1&__expo_disable_auto_launch=1';

const WAIT_FOR_SCREEN = `
	const end = Date.now() + 15_000;
	while ((await app.getByText(/./).count()) === 0 && Date.now() < end) await sleep(200);
	await app.waitForIdle();
`;

interface Copy {
	display: number;
	size: { width: number; height: number; scale: number };
	/** False until the app has been started. */
	isStarted: boolean;
	ports: readonly number[];
	stopLog: () => void;
}

export interface AndroidHostOptions {
	home: string;
	instance: string;
	processRunner: ProcessRunner;
	/** Memory of the emulator, in MB. By default a third of this computer's. */
	memory?: number;
	/** `swiftshader` draws without a graphics card. */
	gpu?: string;
}

/** Runs copies of an Android app side by side in one emulator, each on a display of its own. */
export class AndroidHost implements AppHost {
	readonly platform = 'android';
	private readonly emulator: Emulator;
	private readonly copies: ApkCopies;
	private readonly runner: ProcessRunner;
	private readonly unpacked = new Map<string, UnpackedApk>();
	private readonly open = new Map<string, Copy>();
	/** The emulator and everything made for it. */
	private readonly state: string;
	private readonly installedFile: string;
	private installing: Promise<unknown> = Promise.resolve();

	constructor({ home, instance, processRunner, memory = defaultMemory(), gpu = 'host' }: AndroidHostOptions) {
		this.runner = processRunner;
		this.emulator = new Emulator({ home, instance, runner: processRunner, memory, gpu });
		this.state = join(home, 'android', `state-${instance}`);
		this.copies = new ApkCopies(this.state, processRunner);
		this.installedFile = join(this.state, 'installed.json');
	}

	accepts(path: string): boolean {
		return path.endsWith('.apk');
	}

	/** Checks that all the parts are there. Returns the Android version that copies run on. */
	async setup(): Promise<string> {
		const { systemImage } = await this.emulator.prepare();
		return systemImage.split('/')[1] ?? systemImage;
	}

	async prepareApp(path: string): Promise<PreparedApp> {
		if (!(await exists(path))) throw new Error(`${path} doesn't exist`);
		const { sdk } = await this.emulator.start();
		const apk = await this.copies.unpack(path, sdk);
		this.unpacked.set(path, apk);
		return { app: path, bundleId: apk.applicationId, scheme: developmentScheme(apk.schemes) };
	}

	async launch({ app, profile, device, ports, isFromMetro, signal }: LaunchOptions): Promise<RunningApp> {
		const size = parseDevice(device);
		const apk = this.unpacked.get(app);
		if (!apk) throw new Error(`${app} was not prepared`);
		const emulator = await this.emulator.start();
		const id = copyId(apk.applicationId, profile);
		await this.install(apk, id, emulator, signal);
		for (const port of ports) {
			const reverse = await emulator.adb(['reverse', `tcp:${port}`, `tcp:${port}`], signal);
			assertSuccessful(reverse, `Giving the app port ${port}`);
		}
		const log = join(this.emulator.logFolder, `${profile}.log`);
		const stopLog = await emulator.follow(
			['logcat', '-v', 'time', '-T', '1', `--uid=${await userId(emulator, id)}`],
			log,
		);
		const { scale } = size;
		const display = await emulator.driver.send('open', {
			name: profile,
			width: size.width * scale,
			height: size.height * scale,
			density: POINTS_PER_INCH * scale,
		});
		this.open.set(id, { display, size, isStarted: false, ports, stopLog });
		try {
			if (!isFromMetro) {
				await this.start(id, '-a android.intent.action.MAIN -c android.intent.category.LAUNCHER', signal);
			}
		} catch (error) {
			await this.quit(id);
			throw error;
		}
		return { id, log };
	}

	async running(): Promise<Set<string>> {
		const { running } = this.emulator;
		if (!running) return new Set();
		const processes = await running.adb(['shell', 'ps -A -o NAME']);
		const names = new Set(processes.stdout.split(/\s+/));
		return new Set([...this.open].filter(([id, { isStarted }]) => !isStarted || names.has(id)).map(([id]) => id));
	}

	async openMetro(id: string, scheme: string, metro: string, signal: AbortSignal): Promise<void> {
		const url = launcherUrl(scheme, metro) + DEV_MENU_OFF;
		await this.start(id, `-a android.intent.action.VIEW -d '${url.replaceAll("'", '%27')}'`, signal);
	}

	async settle(id: string): Promise<void> {
		await this.evaluate(id, WAIT_FOR_SCREEN, { timeoutMs: 20_000 });
	}

	async evaluate(
		id: string,
		script: string,
		{ snapshot = false, timeoutMs = 60_000 }: { snapshot?: boolean; timeoutMs?: number } = {},
	): Promise<ScriptResult> {
		const { copy, emulator } = this.find(id);
		const { scale, width, height } = copy.size;
		const job: ScriptJob = { port: emulator.driverPort, display: copy.display, scale, width, height, script, snapshot };
		const timeout = AbortSignal.timeout(timeoutMs);
		const result = await this.runner.run(process.execPath, [...scriptFlags(), scriptFile(), JSON.stringify(job)], {
			cleanEnv: true,
			env: {},
			signal: timeout,
		});
		if (timeout.aborted) return { ok: false, error: `The script took longer than ${timeoutMs / 1_000} s` };
		try {
			return JSON.parse(result.stdout) as ScriptResult;
		} catch {
			return { ok: false, error: result.stderr.trim().slice(-2_000) || 'The script returned more than fits' };
		}
	}

	async screenshot(id: string, path: string): Promise<void> {
		const { copy, emulator } = this.find(id);
		const { width, height } = copy.size;
		const image = await emulator.driver.send('screenshot', { display: copy.display, width, height });
		await writeFile(path, Buffer.from(image, 'base64'));
	}

	async quit(id: string): Promise<void> {
		const copy = this.open.get(id);
		const { running } = this.emulator;
		this.open.delete(id);
		copy?.stopLog();
		if (!copy || !running) return;
		await running.adb(['shell', `am force-stop ${id}`]);
		const isUsed = (port: number) => [...this.open.values()].some(({ ports }) => ports.includes(port));
		for (const port of copy.ports) if (!isUsed(port)) await running.adb(['reverse', '--remove', `tcp:${port}`]);
		try {
			await running.driver.send('close', { display: copy.display });
		} catch {
			// If the emulator has died, its displays have too.
		}
	}

	async deleteProfile(applicationId: string, profile: string): Promise<void> {
		const emulator = await this.emulator.start();
		const id = copyId(applicationId, profile);
		if (!(await installedCopies(emulator.adb)).has(id)) return;
		assertSuccessful(await emulator.adb(['uninstall', id]), `Removing ${id}`);
	}

	async stop(): Promise<void> {
		for (const { stopLog } of this.open.values()) stopLog();
		this.open.clear();
		await this.emulator.stop();
	}

	private async start(id: string, intent: string, signal: AbortSignal): Promise<void> {
		const { copy, emulator } = this.find(id);
		// Every copy takes the same links, so the intent names the one it is for.
		const command = `am start --display ${copy.display} -n ${await mainActivity(emulator, id)} ${intent}`;
		const result = await emulator.adb(['shell', command], signal);
		if (result.exitCode !== 0 || /^Error/m.test(result.stdout + result.stderr)) {
			throw new Error(`Android didn't start the app: ${(result.stdout + result.stderr).trim()}`);
		}
		copy.isStarted = true;
		const deadline = Date.now() + START_TIMEOUT_MS;
		while (!(await this.running()).has(id)) {
			if (Date.now() > deadline) throw new Error('The app exited as it started');
			await delay(200, undefined, { signal });
		}
	}

	/** One at a time, as installing keeps the disk and the emulator busy. */
	private async install(apk: UnpackedApk, id: string, emulator: RunningEmulator, signal: AbortSignal): Promise<void> {
		const before = this.installing;
		const turn = (async () => {
			await before;
			signal.throwIfAborted();
			await this.installNow(apk, id, emulator, signal);
		})();
		this.installing = Promise.allSettled([turn]);
		await turn;
	}

	private async installNow(
		apk: UnpackedApk,
		id: string,
		{ adb, sdk }: RunningEmulator,
		signal: AbortSignal,
	): Promise<void> {
		const installed = await this.readInstalled();
		if (installed[id] === apk.key && (await installedCopies(adb)).has(id)) return;
		const copy = await this.copies.make(apk, id, sdk);
		const result = await adb(['install', '-r', '-t', '-g', copy], signal);
		await rm(dirname(copy), { recursive: true, force: true });
		if (result.stderr.includes('INSUFFICIENT_STORAGE')) {
			throw new Error(`The emulator is full. Delete ${this.state} to start over without the saved copies.`);
		}
		assertSuccessful(result, `Installing ${id}`);
		await writeFile(`${this.installedFile}.partial`, JSON.stringify({ ...installed, [id]: apk.key }));
		await rename(`${this.installedFile}.partial`, this.installedFile);
		await waitForOverlays(adb, id, signal);
	}

	private async readInstalled(): Promise<Record<string, string>> {
		if (!(await exists(this.installedFile))) return {};
		return JSON.parse(await readFile(this.installedFile, 'utf8')) as Record<string, string>;
	}

	private find(id: string): { copy: Copy; emulator: RunningEmulator } {
		const copy = this.open.get(id);
		const emulator = this.emulator.running;
		if (!copy || !emulator) throw new Error('The app is not running');
		return { copy, emulator };
	}
}

/** Android takes 1.5 GB and a large app in development up to 1 GB per copy. With too little, everything swaps and slows down. */
function defaultMemory(): number {
	return Math.min(Math.max(Math.round(totalmem() / 3 / 1_048_576), 4_096), 12_288);
}

/** Part of an application ID starts with a letter and has no dashes. */
function copyId(applicationId: string, profile: string): string {
	return `${applicationId}.dd_${profile.replaceAll('-', '_')}`;
}

/** The scale is the same for all, because apps take it from the main display. */
function parseDevice(device: string | undefined): Copy['size'] {
	if (device === undefined) return DEFAULT_SCREEN;
	const [, width, height] = /^(\d{3,4})x(\d{3,4})$/.exec(device) ?? [];
	if (!width || !height) throw new Error(`'${device}' is no Android screen. Give its size in points, such as 412x915`);
	return { ...DEFAULT_SCREEN, width: Number(width), height: Number(height) };
}

async function installedCopies(adb: RunningEmulator['adb']): Promise<Set<string>> {
	const packages = await adb(['shell', 'pm list packages']);
	assertSuccessful(packages, 'Listing the installed apps');
	return new Set([...packages.stdout.matchAll(/^package:(\S+)/gm)].map(([, name = '']) => name));
}

async function userId({ adb }: RunningEmulator, id: string): Promise<string> {
	const packages = await adb(['shell', `pm list packages -U ${id}`]);
	const uid = packages.stdout
		.split('\n')
		.map((line) => /^package:(\S+) uid:(\d+)/.exec(line))
		.find((match) => match?.[1] === id)?.[2];
	if (!uid) throw new Error(`${id} is not installed`);
	return uid;
}

/**
 * Android gives a new app the system's overlays, such as its colors, a while after installing it. If the app runs by then,
 * Android destroys its screen and makes a new one, and what was typed is lost. Goes on without them in the end, because an
 * app works either way.
 */
async function waitForOverlays(adb: RunningEmulator['adb'], id: string, signal: AbortSignal): Promise<void> {
	const deadline = Date.now() + OVERLAYS_TIMEOUT_MS;
	const hasOverlays = async (app: string) =>
		(await adb(['shell', `dumpsys package ${app}`], signal)).stdout.includes(' overlay paths:');
	// A system image may have none at all.
	if (!(await hasOverlays('com.android.shell'))) return;
	while (!(await hasOverlays(id)) && Date.now() < deadline) await delay(100, undefined, { signal });
}

async function mainActivity({ adb }: RunningEmulator, id: string): Promise<string> {
	const command = `cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.LAUNCHER ${id}`;
	const activity = (await adb(['shell', command])).stdout.trim().split('\n').at(-1)?.trim() ?? '';
	if (!activity.startsWith(`${id}/`)) throw new Error('The app has no screen to start with');
	return activity;
}

/**
 * A script comes from an agent that may be allowed to test the app and nothing else. Node's permission model keeps it from
 * files and other programs. Bun, which runs DeviceDock only in development, has none.
 */
function scriptFlags(): string[] {
	if (!process.allowedNodeEnvironmentFlags.has('--permission')) return [];
	const flags = [
		'--permission',
		`--allow-fs-read=${join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '*')}`,
	];
	if (process.allowedNodeEnvironmentFlags.has('--allow-net')) flags.push('--allow-net');
	return flags;
}

function scriptFile(): string {
	return fileURLToPath(new URL(`script-main${import.meta.url.endsWith('.ts') ? '.ts' : '.js'}`, import.meta.url));
}
