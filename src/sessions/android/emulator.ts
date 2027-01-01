import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { DriverClient } from './driver-client.js';
import { findSdk, type AndroidSdk } from './sdk.js';

import { assertSuccessful } from '../../adapters/types.js';
import { exists } from '../files.js';

import type { ProcessResult, ProcessRunner } from '../../process.js';

const AVD = 'devicedock';
const DRIVER_SOCKET = 'devicedock';
const DRIVER_ON_DEVICE = '/data/local/tmp/devicedock-driver.jar';
/** Any adb server looks for emulators on the ports below these. */
const FIRST_PORT = 5_600;
const LAST_PORT = 5_680;
/** The first start takes minutes on a slow machine. An emulator that ends is noticed at once. */
const BOOT_TIMEOUT_MS = 600_000;
const STOP_TIMEOUT_MS = 20_000;

export const POINTS_PER_INCH = 160;
/** The size of a common phone. Two pixels per point look right and take less memory than a phone's three. */
export const DEFAULT_SCREEN = { width: 412, height: 915, scale: 2 };

const SETTINGS = [
	// A crashed app must not cover the others with a dialog.
	'settings put global hide_error_dialogs 1',
	'settings put global verifier_verify_adb_installs 0',
	'settings put global stay_on_while_plugged_in 7',
];

interface State {
	pid: number;
	port: number;
	adbPort: number;
}

export interface EmulatorOptions {
	/** DeviceDock's own directory. */
	home: string;
	/** Brokers with different instances have an emulator each. */
	instance: string;
	runner: ProcessRunner;
	/** Memory of the emulator, in MB. */
	memory: number;
	/** How the emulator draws, as its `-gpu` option takes it. */
	gpu: string;
}

/** A started emulator, with its driver. */
export interface RunningEmulator {
	sdk: AndroidSdk;
	driver: DriverClient;
	/** Where other connections to the driver go. */
	driverPort: number;
	adb: (args: readonly string[], signal?: AbortSignal) => Promise<ProcessResult>;
	/** Runs a command that goes on until the returned function ends it, with its output in a file. */
	follow: (args: readonly string[], path: string) => Promise<() => void>;
}

/**
 * DeviceDock's own emulator, without a window or sound. It has its own adb server, so that it doesn't turn up among the
 * devices of anyone else: a second device there breaks every adb command that names none.
 */
export class Emulator {
	private starting?: Promise<RunningEmulator>;
	private readonly folder: string;

	constructor(private readonly options: EmulatorOptions) {
		this.folder = join(options.home, 'android', `state-${options.instance}`);
	}

	/** Undefined while it is off or starting. */
	running?: RunningEmulator;

	get logFolder(): string {
		return join(this.folder, 'logs');
	}

	async start(): Promise<RunningEmulator> {
		this.starting ??= this.boot();
		try {
			return await this.starting;
		} catch (error) {
			this.starting = undefined;
			await this.stop();
			throw error;
		}
	}

	async stop(): Promise<void> {
		await this.starting?.catch(() => {});
		this.starting = undefined;
		this.running?.driver.close();
		this.running = undefined;
		const state = await this.readState();
		if (!state) return;
		const { adb } = await findSdk(this.options.runner);
		const run = async (...args: string[]) =>
			this.options.runner.run(adb, ['-s', serial(state.port), ...args], {
				env: adbEnvironment(state.adbPort),
				signal: AbortSignal.timeout(10_000),
			});
		if (await this.isOurs(state)) {
			// Turning it off is like pulling the plug, and the apps' data has to last.
			await run('shell', 'sync');
			await run('emu', 'kill');
			const deadline = Date.now() + STOP_TIMEOUT_MS;
			while (Date.now() < deadline && (await this.isOurs(state))) await delay(100);
			if (await this.isOurs(state)) await this.kill(state.pid);
		}
		// An emulator that died by itself leaves its adb server.
		await run('kill-server');
		await rm(this.stateFile, { force: true });
	}

	/** Finds the SDK and builds the driver, without starting anything. */
	async prepare(): Promise<AndroidSdk> {
		const sdk = await findSdk(this.options.runner);
		await this.buildDriver(sdk);
		return sdk;
	}

	private get stateFile(): string {
		return join(this.folder, 'emulator.json');
	}

	private async boot(): Promise<RunningEmulator> {
		const { runner, memory, gpu } = this.options;
		const sdk = await findSdk(runner);
		const [driver] = await Promise.all([this.buildDriver(sdk), this.writeDevice(sdk)]);
		const port = await findPort();
		const adbPort = await freePort(0);
		const env = { ...sdk.env, ...adbEnvironment(adbPort) };
		const adb: RunningEmulator['adb'] = async (args, signal) =>
			runner.run(sdk.adb, ['-s', serial(port), ...args], { env, signal });
		assertSuccessful(await runner.run(sdk.adb, ['start-server'], { env }), 'Starting adb');

		const log = join(this.folder, 'emulator.log');
		const output = await open(log, 'w');
		const flags = ['-no-window', '-no-audio', '-no-boot-anim', '-no-snapshot', '-no-metrics', '-gpu', gpu];
		const emulator = spawn(sdk.emulator, ['-avd', AVD, '-port', String(port), '-memory', String(memory), ...flags], {
			detached: true,
			windowsHide: true,
			stdio: ['ignore', output.fd, output.fd],
			env: { ...process.env, ...env, ANDROID_AVD_HOME: join(this.folder, 'avd') },
		});
		await output.close();
		const died = new AbortController();
		const end = () => {
			died.abort();
			this.running?.driver.close();
			this.running = undefined;
			this.starting = undefined;
		};
		emulator.once('error', end);
		emulator.once('exit', end);
		emulator.unref();
		await this.writeState({ pid: emulator.pid ?? 0, port, adbPort });

		const shell = async (command: string) => adb(['shell', command], died.signal);
		const deadline = Date.now() + BOOT_TIMEOUT_MS;
		while ((await shell('getprop sys.boot_completed')).stdout.trim() !== '1') {
			if (died.signal.aborted || Date.now() > deadline) {
				const tail = (await readFile(log, 'utf8')).trim().split('\n').slice(-8).join('\n');
				throw new Error(`The Android emulator didn't start. The end of ${log}:\n${tail}`);
			}
			await delay(500);
		}
		assertSuccessful(await shell(SETTINGS.join(' && ')), 'Setting up the emulator');
		assertSuccessful(await adb(['push', driver, DRIVER_ON_DEVICE]), 'Installing the driver');
		const forward = await adb(['forward', 'tcp:0', `localabstract:${DRIVER_SOCKET}`]);
		assertSuccessful(forward, 'Connecting the driver');
		const driverPort = Number(forward.stdout.trim());

		const follow: RunningEmulator['follow'] = async (args, path) => {
			const file = await open(path, 'w');
			const child = spawn(sdk.adb, ['-s', serial(port), ...args], {
				stdio: ['ignore', file.fd, file.fd],
				windowsHide: true,
				env: { ...process.env, ...env },
			});
			child.on('error', () => {});
			await file.close();
			return () => child.kill();
		};
		const driverLog = join(this.folder, 'driver.log');
		await follow(['shell', `CLASSPATH=${DRIVER_ON_DEVICE} app_process / Driver ${DRIVER_SOCKET}`], driverLog);
		const client = await connectDriver(driverPort, driverLog);
		if (died.signal.aborted) throw new Error(`The Android emulator ended as it started. See ${log}`);
		this.running = { sdk, adb, follow, driverPort, driver: client };
		return this.running;
	}

	/** The pid may belong to another process by now. */
	private async isOurs({ pid, port }: State): Promise<boolean> {
		if (pid <= 0) return false;
		const { runner } = this.options;
		const { stdout } =
			process.platform === 'win32'
				? await runner.run('powershell', [
						'-NoProfile',
						'-Command',
						`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
					])
				: await runner.run('ps', ['-o', 'command=', '-p', String(pid)]);
		return stdout.includes(`-avd ${AVD} -port ${port}`);
	}

	private async kill(pid: number): Promise<void> {
		// On Windows the emulator is a child of the process that was started.
		if (process.platform === 'win32') await this.options.runner.run('taskkill', ['/PID', String(pid), '/T', '/F']);
		else process.kill(pid, 'SIGKILL');
	}

	private async readState(): Promise<State | undefined> {
		return (await exists(this.stateFile)) ? (JSON.parse(await readFile(this.stateFile, 'utf8')) as State) : undefined;
	}

	private async writeState(state: State): Promise<void> {
		await writeFile(`${this.stateFile}.partial`, JSON.stringify(state));
		await rename(`${this.stateFile}.partial`, this.stateFile);
	}

	private async writeDevice({ systemImage, abi }: AndroidSdk): Promise<void> {
		const avds = join(this.folder, 'avd');
		const device = join(avds, `${AVD}.avd`);
		await mkdir(device, { recursive: true });
		await mkdir(this.logFolder, { recursive: true });
		const config = {
			AvdId: AVD,
			'abi.type': abi,
			'disk.dataPartition.size': '12G',
			'hw.audioInput': 'no',
			'hw.audioOutput': 'no',
			'hw.camera.back': 'emulated',
			'hw.camera.front': 'emulated',
			'hw.cpu.arch': abi === 'x86_64' ? 'x86_64' : 'arm64',
			'hw.cpu.ncore': 4,
			'hw.gpu.enabled': 'yes',
			'hw.keyboard': 'yes',
			// Nobody looks at the main display, but apps measure with it before they know which one they are on.
			'hw.lcd.density': DEFAULT_SCREEN.scale * POINTS_PER_INCH,
			'hw.lcd.height': DEFAULT_SCREEN.height * DEFAULT_SCREEN.scale,
			'hw.lcd.width': DEFAULT_SCREEN.width * DEFAULT_SCREEN.scale,
			'hw.sdCard': 'no',
			'image.sysdir.1': `${systemImage}/`,
			'tag.id': systemImage.split('/').at(-2),
			'vm.heapSize': 512,
		};
		const lines = Object.entries(config).map(([name, value]) => `${name}=${value}`);
		await writeFile(join(device, 'config.ini'), `${lines.join('\n')}\n`);
		await writeFile(join(avds, `${AVD}.ini`), `path=${device}\n`);
	}

	private async buildDriver(sdk: AndroidSdk): Promise<string> {
		const source = await driverSource();
		const key = createHash('sha256')
			.update(await readFile(source))
			.digest('hex')
			.slice(0, 12);
		const folder = join(this.options.home, 'android', `driver-${key}`);
		const jar = join(folder, 'driver.jar');
		if (await exists(jar)) return jar;
		const partial = `${folder}.partial`;
		await rm(partial, { recursive: true, force: true });
		await mkdir(partial, { recursive: true });
		const run = async (command: string, args: string[]) => {
			const result = await this.options.runner.run(command, args, { env: sdk.env, cwd: partial });
			assertSuccessful(result, `Building the Android driver with ${command}`);
		};
		await run(sdk.javac, ['--release', '17', '-nowarn', '-cp', sdk.androidJar, '-d', 'classes', source]);
		await run(sdk.jar, ['--create', '--file', 'classes.jar', '-C', 'classes', '.']);
		const d8 = ['-cp', sdk.d8Jar, 'com.android.tools.r8.D8', '--min-api', '34', '--lib', sdk.androidJar];
		await run(sdk.java, [...d8, '--output', 'driver.jar', 'classes.jar']);
		await rename(partial, folder);
		return jar;
	}
}

function serial(port: number): string {
	return `emulator-${port}`;
}

/** The server finds no emulators by itself, and leaves phones on USB and in the network to the usual one. */
function adbEnvironment(port: number): NodeJS.ProcessEnv {
	return {
		ANDROID_ADB_SERVER_PORT: String(port),
		ADB_LOCAL_TRANSPORT_MAX_PORT: '5553',
		ADB_USB: '0',
		ADB_MDNS: '0',
	};
}

async function connectDriver(port: number, log: string): Promise<DriverClient> {
	const deadline = Date.now() + 30_000;
	while (!(await readFile(log, 'utf8')).includes('ready')) {
		if (Date.now() > deadline) throw new Error(`The Android driver didn't start: ${await readFile(log, 'utf8')}`);
		await delay(100);
	}
	return DriverClient.connect(port);
}

async function findPort(): Promise<number> {
	for (let port = FIRST_PORT; port <= LAST_PORT; port += 2) {
		try {
			await Promise.all([freePort(port), freePort(port + 1)]);
			return port;
		} catch {
			// Another emulator has it.
		}
	}
	throw new Error(`No free emulator port from ${FIRST_PORT} to ${LAST_PORT}`);
}

async function freePort(port: number): Promise<number> {
	const server = createServer();
	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(port, '127.0.0.1', resolve);
	});
	const found = (server.address() as AddressInfo).port;
	await new Promise((resolve) => {
		server.close(resolve);
	});
	return found;
}

/** The build has one more folder above this file than the source has. */
async function driverSource(): Promise<string> {
	let folder = dirname(fileURLToPath(import.meta.url));
	while (folder !== dirname(folder)) {
		const path = join(folder, 'android', 'Driver.java');
		if (await exists(path)) return path;
		folder = dirname(folder);
	}
	throw new Error("DeviceDock's Android driver is missing. Install the package again.");
}
