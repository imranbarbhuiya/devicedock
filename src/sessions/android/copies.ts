import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { readManifest, renameManifest, renameResources, type AppManifest } from './manifest.js';
import { ZipFile } from './zip.js';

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
		const [manifest, resources] = await Promise.all([
			readFile(join(apk.folder, MANIFEST)),
			readFile(join(apk.folder, RESOURCES)),
		]);
		const base = await ZipFile.open(join(apk.folder, 'base.apk'));
		try {
			// Android reads the resource table in place, so it has to be stored without compression and aligned.
			await base.copyTo(loose, () => true, {
				[MANIFEST]: renameManifest(manifest, applicationId),
				[RESOURCES]: renameResources(resources, apk.applicationId, applicationId),
			});
		} finally {
			await base.close();
		}
		await this.run(sdk.zipalign, ['-P', '16', '-f', '4', loose, result], sdk);
		await rm(loose);
		const sign = ['sign', '--ks', keystore, '--ks-pass', `pass:${PASSWORD}`, '--v4-signing-enabled', 'false'];
		await this.run(sdk.java, ['-jar', sdk.apksignerJar, ...sign, result], sdk);
		return result;
	}

	private async unpackTo(folder: string, apk: string, sdk: AndroidSdk): Promise<void> {
		const partial = `${folder}.partial`;
		await rm(partial, { recursive: true, force: true });
		await mkdir(partial, { recursive: true });
		const archive = await openApk(apk);
		try {
			const own = `lib/${sdk.abi}/`;
			const hasOwn = archive.entries.some(({ name }) => name.startsWith(own));
			if (!hasOwn && archive.entries.some(({ name }) => name.startsWith('lib/'))) {
				throw new Error(`${apk} has no code for ${sdk.abi}, which this computer's emulator runs`);
			}
			await Promise.all([
				writeFile(join(partial, MANIFEST), await archive.read(MANIFEST)),
				writeFile(join(partial, RESOURCES), await archive.read(RESOURCES)),
			]);
			// The old signature is void, and code for other processors only takes time and space.
			await archive.copyTo(
				join(partial, 'base.apk'),
				(name) =>
					name !== MANIFEST &&
					name !== RESOURCES &&
					!/^META-INF\/(?:MANIFEST\.MF|[^/]+\.(?:RSA|DSA|EC|SF))$/.test(name) &&
					(!name.startsWith('lib/') || name.startsWith(own)),
			);
		} finally {
			await archive.close();
		}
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
				sdk.keytool,
				['-genkeypair', '-keystore', partial, '-storepass', PASSWORD, '-alias', 'devicedock', ...options],
				sdk,
			);
			await rename(partial, path);
			return path;
		});
	}

	private async run(command: string, args: string[], sdk: AndroidSdk): Promise<void> {
		assertSuccessful(await this.runner.run(command, args, { env: sdk.env }), `Running ${command}`);
	}
}

async function openApk(path: string): Promise<ZipFile> {
	let archive: ZipFile;
	try {
		archive = await ZipFile.open(path);
	} catch {
		throw new Error(`${path} is not an Android app`);
	}
	if (archive.entries.some(({ name }) => name === MANIFEST)) return archive;
	await archive.close();
	throw new Error(`${path} is not an Android app`);
}
