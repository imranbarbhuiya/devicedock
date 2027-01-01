import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { readManifest, renameManifest, renameResources, type AppManifest } from './manifest.js';

import { assertSuccessful } from '../../adapters/types.js';
import { exists, Shared } from '../files.js';

import type { ProcessRunner } from '../../process.js';
import type { AndroidSdk } from './sdk.js';

/** Raise this when copies come out differently, so installed ones are replaced. */
const FORMAT = 1;
const KEPT_BUILDS = 4;
const MANIFEST = 'AndroidManifest.xml';
const RESOURCES = 'resources.arsc';
const PASSWORD = 'devicedock';
const ABIS = ['arm64-v8a', 'armeabi-v7a', 'armeabi', 'x86', 'x86_64'];

export interface UnpackedApk extends AppManifest {
	folder: string;
	/** Changes with the APK. */
	key: string;
}

/**
 * Android installs an app once per application ID. This makes copies of an APK that differ only in that ID, so that each
 * can be installed beside the others with its own data. The code stays as it is.
 */
export class ApkCopies {
	private readonly unpacking = new Shared<UnpackedApk>();
	private readonly keys = new Shared<string>();

	constructor(
		private readonly home: string,
		private readonly runner: ProcessRunner,
	) {}

	async unpack(apk: string, sdk: AndroidSdk): Promise<UnpackedApk> {
		return this.unpacking.do(apk, async () => {
			const { mtimeMs, size } = await stat(apk);
			const key = createHash('sha256')
				.update([FORMAT, sdk.abi, apk, mtimeMs, size].join('\0'))
				.digest('hex')
				.slice(0, 16);
			const folder = join(this.home, 'apps', key);
			if (!(await exists(folder))) await this.unpackTo(folder, apk, sdk);
			return { ...readManifest(await readFile(join(folder, MANIFEST))), folder, key };
		});
	}

	/** Writes an installable copy and returns its path. The caller deletes it. */
	async make(apk: UnpackedApk, applicationId: string, sdk: AndroidSdk): Promise<string> {
		const keystore = await this.keystore(sdk);
		const folder = join(this.home, 'copies', applicationId);
		await rm(folder, { recursive: true, force: true });
		await mkdir(folder, { recursive: true });
		const loose = join(folder, 'loose.apk');
		const result = join(folder, 'copy.apk');
		await copyFile(join(apk.folder, 'base.apk'), loose, constants.COPYFILE_FICLONE);
		await Promise.all([
			writeFile(join(folder, MANIFEST), renameManifest(await readFile(join(apk.folder, MANIFEST)), applicationId)),
			writeFile(
				join(folder, RESOURCES),
				renameResources(await readFile(join(apk.folder, RESOURCES)), apk.applicationId, applicationId),
			),
		]);
		// Android reads the resource table in place, so it has to be stored without compression and aligned.
		await this.run('zip', ['-g', '-0', '-q', '-X', loose, MANIFEST, RESOURCES], sdk, folder);
		await this.run(join(sdk.buildTools, 'zipalign'), ['-P', '16', '-f', '4', loose, result], sdk);
		await rm(loose);
		const sign = ['sign', '--ks', keystore, '--ks-pass', `pass:${PASSWORD}`, '--v4-signing-enabled', 'false'];
		await this.run(join(sdk.buildTools, 'apksigner'), [...sign, result], sdk);
		return result;
	}

	private async unpackTo(folder: string, apk: string, sdk: AndroidSdk): Promise<void> {
		const partial = `${folder}.partial`;
		await rm(partial, { recursive: true, force: true });
		await mkdir(partial, { recursive: true });
		const unzip = await this.runner.run('unzip', ['-qo', apk, MANIFEST, RESOURCES, '-d', partial]);
		if (unzip.exitCode !== 0) throw new Error(`${apk} is not an Android app`);
		const base = join(partial, 'base.apk');
		await copyFile(apk, base, constants.COPYFILE_FICLONE);
		// The old signature is void, and code for other processors only takes time and space.
		const unused = [MANIFEST, RESOURCES, 'META-INF/*.RSA', 'META-INF/*.SF', 'META-INF/MANIFEST.MF'];
		const listing = await this.runner.run('unzip', ['-Z1', apk, `lib/${sdk.abi}/*`]);
		if (listing.exitCode === 0) unused.push(...ABIS.filter((abi) => abi !== sdk.abi).map((abi) => `lib/${abi}/*`));
		await this.run('zip', ['-q', '-d', base, ...unused], sdk);
		await rename(partial, folder);
		await this.forgetOldBuilds(dirname(folder));
	}

	private async forgetOldBuilds(folder: string): Promise<void> {
		const builds = await Promise.all(
			(await readdir(folder)).map(async (name) => {
				const path = join(folder, name);
				return { path, at: (await stat(path)).mtimeMs };
			}),
		);
		const old = builds.toSorted((a, b) => b.at - a.at).slice(KEPT_BUILDS);
		await Promise.all(old.map(async ({ path }) => rm(path, { recursive: true, force: true })));
	}

	/** All copies share one signature, so that a new build installs over an old one and keeps its data. */
	private async keystore(sdk: AndroidSdk): Promise<string> {
		const path = join(this.home, 'devicedock.keystore');
		return this.keys.do(path, async () => {
			if (await exists(path)) return path;
			const partial = `${path}.partial`;
			await rm(partial, { force: true });
			const options = ['-keyalg', 'RSA', '-keysize', '2048', '-validity', '10000', '-dname', 'CN=DeviceDock'];
			await this.run(
				'keytool',
				['-genkeypair', '-keystore', partial, '-storepass', PASSWORD, '-alias', 'devicedock', ...options],
				sdk,
			);
			await rename(partial, path);
			return path;
		});
	}

	private async run(command: string, args: string[], sdk: AndroidSdk, cwd?: string): Promise<void> {
		assertSuccessful(await this.runner.run(command, args, { env: sdk.env, cwd }), `Running ${command}`);
	}
}
