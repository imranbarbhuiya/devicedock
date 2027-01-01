import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { exists } from '../files.js';

import type { ProcessRunner } from '../../process.js';

/** Displays with an input focus of their own came with Android 14. */
const OLDEST_API = 34;
const EXE = process.platform === 'win32' ? '.exe' : '';
const ABI = process.arch === 'arm64' ? 'arm64-v8a' : 'x86_64';

export interface AndroidSdk {
	adb: string;
	emulator: string;
	zipalign: string;
	java: string;
	javac: string;
	jar: string;
	keytool: string;
	/** Run with Java: the scripts around these need a shell, which differs between systems. */
	apksignerJar: string;
	d8Jar: string;
	/** The classes of Android, to compile the driver against. */
	androidJar: string;
	/** Relative to the SDK, with slashes on every system. */
	systemImage: string;
	abi: string;
	/** What the SDK's tools need to run. */
	env: NodeJS.ProcessEnv;
}

/** Finds the installed SDK and Java, and says what to install if a part is missing. */
export async function findSdk(runner: ProcessRunner): Promise<AndroidSdk> {
	const root = await findFolder([
		process.env.ANDROID_HOME,
		process.env.ANDROID_SDK_ROOT,
		join(homedir(), 'Library', 'Android', 'sdk'),
		join(homedir(), 'Android', 'Sdk'),
		process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),
	]);
	if (!root) throw new Error('No Android SDK found. Install Android Studio, or set ANDROID_HOME.');
	const buildTools = newest(await list(join(root, 'build-tools')));
	const platform = newest(await list(join(root, 'platforms')));
	const systemImage = await findSystemImage(root);
	const missing = [
		(await exists(join(root, 'platform-tools', `adb${EXE}`))) ? undefined : 'platform-tools',
		(await exists(join(root, 'emulator', `emulator${EXE}`))) ? undefined : 'emulator',
		buildTools ? undefined : 'build-tools;36.0.0',
		platform && version(platform) >= OLDEST_API ? undefined : 'platforms;android-36',
		systemImage ? undefined : `system-images;android-36;google_apis;${ABI}`,
	].filter((name) => name !== undefined);
	if (missing.length > 0 || !buildTools || !platform || !systemImage) {
		throw new Error(
			`The Android SDK in ${root} lacks a part. Run: sdkmanager ${missing.map((name) => `"${name}"`).join(' ')}`,
		);
	}
	const java = await findJava(runner);
	return {
		adb: join(root, 'platform-tools', `adb${EXE}`),
		emulator: join(root, 'emulator', `emulator${EXE}`),
		zipalign: join(root, 'build-tools', buildTools, `zipalign${EXE}`),
		java: join(java, 'bin', `java${EXE}`),
		javac: join(java, 'bin', `javac${EXE}`),
		jar: join(java, 'bin', `jar${EXE}`),
		keytool: join(java, 'bin', `keytool${EXE}`),
		apksignerJar: join(root, 'build-tools', buildTools, 'lib', 'apksigner.jar'),
		d8Jar: join(root, 'build-tools', buildTools, 'lib', 'd8.jar'),
		androidJar: join(root, 'platforms', platform, 'android.jar'),
		systemImage,
		abi: ABI,
		env: {
			ANDROID_HOME: root,
			ANDROID_SDK_ROOT: root,
			JAVA_HOME: java,
		},
	};
}

async function findSystemImage(root: string): Promise<string | undefined> {
	const images = join(root, 'system-images');
	const platforms = (await list(images)).filter((name) => version(name) >= OLDEST_API);
	for (const platform of platforms.toSorted((a, b) => version(b) - version(a))) {
		// Images for watches, televisions and cars have other tags.
		for (const tag of ['google_apis', 'google_apis_playstore', 'default']) {
			if (await exists(join(images, platform, tag, ABI))) return ['system-images', platform, tag, ABI].join('/');
		}
	}
	return undefined;
}

async function findJava(runner: ProcessRunner): Promise<string> {
	const candidates = [
		process.env.JAVA_HOME,
		'/Applications/Android Studio.app/Contents/jbr/Contents/Home',
		'/opt/android-studio/jbr',
		process.env.ProgramFiles && join(process.env.ProgramFiles, 'Android', 'Android Studio', 'jbr'),
	];
	if (process.platform === 'darwin') {
		const found = await runner.run('/usr/libexec/java_home', []);
		if (found.exitCode === 0) candidates.push(found.stdout.trim());
	}
	for (const home of candidates) if (home && (await exists(join(home, 'bin', `javac${EXE}`)))) return home;
	throw new Error('No JDK found. Install Android Studio, or set JAVA_HOME to a JDK.');
}

async function findFolder(candidates: readonly (string | undefined)[]): Promise<string | undefined> {
	for (const path of candidates) if (path && (await exists(path))) return path;
	return undefined;
}

async function list(folder: string): Promise<string[]> {
	return (await exists(folder)) ? readdir(folder) : [];
}

/** Previews, such as "android-Baklava", have no number. */
function version(name: string): number {
	const [major = '', minor = '0'] = /\d+(?:\.\d+)?/.exec(name)?.[0].split('.') ?? [];
	return major ? Number(major) + Number(minor) / 100 : 0;
}

function newest(names: readonly string[]): string | undefined {
	return names
		.filter((name) => /^(?:android-)?[\d.]+$/.test(name))
		.toSorted((a, b) => version(a) - version(b))
		.at(-1);
}
