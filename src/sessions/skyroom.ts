import { createHash } from 'node:crypto';
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { exists, Shared } from './files.js';
import { developmentScheme, launcherUrl } from './host.js';

import { assertSuccessful } from '../adapters/types.js';

import type { ProcessResult, ProcessRunner } from '../process.js';
import type { AppHost, LaunchOptions, PreparedApp, RunningApp } from './host.js';
import type { ScriptResult } from './types.js';

const REPOSITORY = 'https://github.com/Tabonx/SimRun.git';
/** SkyRoom is young and has no releases, so this is the commit DeviceDock was tested with. */
const COMMIT = '7b0ee458dc030d5c352e16799b2b938f1188f190';

/** Expo's dev menu reads these. Its welcome sheet and floating button cover the app. */
const DEV_MENU_ARGUMENTS = [
	'-EXDevMenuIsOnboardingFinished',
	'YES',
	'-EXDevMenuShowsAtLaunch',
	'NO',
	'-EXDevMenuShowFloatingActionButton',
	'NO',
];

export interface SkyRoomOptions {
	/** DeviceDock's own directory, for the build, the apps' data and the unpacked apps. */
	home: string;
	processRunner: ProcessRunner;
	/** Brokers with different instances don't see each other's apps or data. */
	instance: string;
	/** Another SkyRoom checkout that has been built. */
	checkout?: string;
}

/** An app as SkyRoom reports it. */
interface Started {
	pid: number;
	log?: string;
}

interface Failure {
	error?: { code: string; message: string; logTail?: string };
}

/** Runs iOS apps as Mac processes with SkyRoom, without a simulator. The server, its socket and its data are DeviceDock's own. */
export class SkyRoomHost implements AppHost {
	readonly platform = 'ios';
	private readonly checkout: string;
	private readonly runner: ProcessRunner;
	private readonly unpacking = new Shared<string>();

	constructor(private readonly options: SkyRoomOptions) {
		this.checkout = options.checkout ?? join(options.home, 'skyroom', COMMIT.slice(0, 12));
		this.runner = options.processRunner;
	}

	accepts(path: string): boolean {
		return path.endsWith('.app') || path.endsWith('.ipa');
	}

	/** Downloads and builds SkyRoom. Returns where it is. */
	async setup(report: (step: string) => void): Promise<string> {
		if (process.platform !== 'darwin' || process.arch !== 'arm64') {
			throw new Error("iOS copies need a Mac with Apple silicon. Android copies don't: devicedock setup android");
		}
		if (await exists(this.binary)) return this.checkout;
		if (this.options.checkout) throw new Error(`${this.checkout} has not been built: run make there`);
		const partial = `${this.checkout}.partial`;
		await rm(partial, { recursive: true, force: true });
		await rm(this.checkout, { recursive: true, force: true });
		await mkdir(partial, { recursive: true });
		const run = async (label: string, command: string, args: string[]) => {
			report(label);
			assertSuccessful(await this.runner.run(command, args, { cwd: partial }), label);
		};
		await run('Preparing the folder', 'git', ['init', '--quiet']);
		await run('Downloading SkyRoom', 'git', ['fetch', '--quiet', '--depth', '1', REPOSITORY, COMMIT]);
		await run('Unpacking SkyRoom', 'git', ['checkout', '--quiet', 'FETCH_HEAD']);
		await rename(partial, this.checkout);
		// Built where it stays, because the build may hold its own path.
		report('Building SkyRoom, about a minute');
		assertSuccessful(await this.runner.run('make', ['-j4', 'core'], { cwd: this.checkout }), 'Building SkyRoom');
		return this.checkout;
	}

	async prepareApp(path: string): Promise<PreparedApp> {
		const app = path.endsWith('.ipa') ? await this.unpacking.do(path, async () => this.unpack(path)) : path;
		const info = join(app, 'Info.plist');
		if (!(await exists(info))) throw new Error(`${path} is not an iOS app`);
		const bundleId = await this.runner.run('plutil', ['-extract', 'CFBundleIdentifier', 'raw', info]);
		assertSuccessful(bundleId, `Reading ${info}`);
		const urlTypes = await this.runner.run('plutil', ['-extract', 'CFBundleURLTypes', 'json', '-o', '-', info]);
		return {
			app,
			bundleId: bundleId.stdout.trim(),
			// An app without URL types has no such key.
			scheme: urlTypes.exitCode === 0 ? developmentScheme(schemes(urlTypes.stdout)) : undefined,
		};
	}

	async launch({ app, profile, device, signal }: LaunchOptions): Promise<RunningApp> {
		const args = ['run', '--json', '--detach', '--headless', '--mute', '--sandbox', '--profile', profileName(profile)];
		if (device) args.push('--device', device);
		const { pid, log } = await this.command<Started>([...args, app, ...DEV_MENU_ARGUMENTS], signal);
		return { id: String(pid), pid, log };
	}

	async running(): Promise<Set<string>> {
		const result = await this.raw(['list', '--json']);
		const { apps = [], error } = parse<{ apps?: Started[] } & Failure>(result);
		if (error && error.code !== 'not_running') throw new Error(error.message);
		return new Set(apps.map(({ pid }) => String(pid)));
	}

	async openMetro(id: string, scheme: string, metro: string, signal: AbortSignal): Promise<void> {
		await this.command(['openurl', '--json', id, launcherUrl(scheme, metro)], signal);
	}

	async settle(id: string): Promise<void> {
		await this.evaluate(id, 'await app.waitForIdle()', { timeoutMs: 15_000 });
	}

	async evaluate(
		id: string,
		script: string,
		{ snapshot, timeoutMs = 60_000 }: { snapshot?: boolean; timeoutMs?: number } = {},
	): Promise<ScriptResult> {
		const args = ['eval', '--json', '--timeout', String(Math.ceil(timeoutMs / 1_000))];
		if (snapshot || !script.trim()) args.push('--snapshot');
		args.push(id);
		// The space keeps a script that starts with a dash from being read as an option.
		if (script.trim()) args.push(` ${script}`);
		const { error, ...result } = parse<Omit<ScriptResult, 'ok' | 'error'> & Failure>(await this.raw(args));
		return { ok: !error, ...result, ...(error && { error: error.message }) };
	}

	async screenshot(id: string, path: string): Promise<void> {
		await this.command(['screenshot', '--json', '--scale', '1', '--output', path, id]);
	}

	async quit(id: string): Promise<void> {
		const { error } = parse<Failure>(await this.raw(['quit', '--json', id]));
		if (error && !['no_such_app', 'not_running', 'app_exited'].includes(error.code)) throw new Error(error.message);
	}

	async deleteProfile(bundleId: string, profile: string): Promise<void> {
		const profiles = await this.command<{ apps: { id: string; profiles: string[] }[] }>(['profiles', '--json']);
		const name = profileName(profile);
		if (!profiles.apps.some((app) => app.id === bundleId && app.profiles.includes(name))) return;
		await this.command(['profiles', 'delete', '--json', bundleId, name]);
	}

	async stop(): Promise<void> {
		if (await exists(this.binary)) await this.raw(['stop']);
	}

	private get binary(): string {
		return join(this.checkout, 'build', 'bin', 'skyroom');
	}

	private async command<T>(args: readonly string[], signal?: AbortSignal): Promise<T> {
		const { error, ...value } = parse<Failure>(await this.raw(args, signal));
		if (error) throw new Error(error.logTail ? `${error.message}\n${error.logTail}` : error.message);
		return value as T;
	}

	private async raw(args: readonly string[], signal?: AbortSignal): Promise<ProcessResult> {
		if (!(await exists(this.binary))) throw new Error("SkyRoom isn't built yet. Run 'devicedock setup' once.");
		const state = join(this.options.home, 'skyroom', `state-${this.options.instance}`);
		await mkdir(join(state, 'data'), { recursive: true });
		return this.runner.run(this.binary, args, {
			signal,
			// An app gets the environment of the command that starts it, so this has none of the user's own variables.
			cleanEnv: true,
			env: {
				HOME: homedir(),
				PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
				...pick(process.env, ['USER', 'TMPDIR', 'DEVELOPER_DIR', 'LANG']),
				SKYROOMD_SOCKET: join(state, 'skyroomd.sock'),
				SKYROOM_DATA: join(state, 'data'),
				SKYROOMD_LOG: join(state, 'skyroomd.log'),
				SKYROOM_SERVER: join(this.checkout, 'build', 'SkyRoom.app', 'Contents', 'MacOS', 'SkyRoom'),
				LLVM_PROFILE_FILE: '/dev/null',
			},
		});
	}

	private async unpack(ipa: string): Promise<string> {
		const { mtimeMs, size } = await stat(ipa);
		const key = createHash('sha256').update(`${ipa}\0${mtimeMs}\0${size}`).digest('hex').slice(0, 16);
		const folder = join(this.options.home, 'apps', key);
		if (!(await exists(folder))) {
			const partial = `${folder}.partial`;
			await rm(partial, { recursive: true, force: true });
			await mkdir(partial, { recursive: true });
			assertSuccessful(await this.runner.run('ditto', ['-xk', ipa, partial]), `Unpacking ${ipa}`);
			await rename(partial, folder);
		}
		const name = (await readdir(join(folder, 'Payload'))).find((entry) => entry.endsWith('.app'));
		if (!name) throw new Error(`${ipa} holds no app`);
		return join(folder, 'Payload', name);
	}
}

function profileName(profile: string): string {
	return `devicedock-${profile}`;
}

function schemes(urlTypes: string): string[] {
	return (JSON.parse(urlTypes) as { CFBundleURLSchemes?: string[] }[]).flatMap((type) => type.CFBundleURLSchemes ?? []);
}

function parse<T>(result: ProcessResult): T {
	try {
		return JSON.parse(result.stdout) as T;
	} catch {
		const output = (result.stderr || result.stdout).trim().slice(-2_000);
		throw new Error(
			`SkyRoom gave no answer (exit code ${result.exitCode ?? result.signal})${output ? `: ${output}` : ''}`,
		);
	}
}

function pick(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
	return Object.fromEntries(names.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
}
