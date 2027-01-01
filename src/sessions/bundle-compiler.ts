import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, mkdir, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { assertSuccessful } from '../adapters/types.js';

import type { ProcessRunner } from '../process.js';

const KEPT_BUNDLES = 4;
const PLATFORM_DIRECTORY: Partial<Record<NodeJS.Platform, string>> = {
	darwin: 'osx-bin',
	linux: 'linux64-bin',
	win32: 'win64-bin',
};

export interface BundleCompilerOptions {
	cacheDir: string;
	processRunner: ProcessRunner;
}

/**
 * Turns a Metro bundle into Hermes bytecode. An app that gets the source compiles all of it itself, and keeps what that
 * took in memory for as long as it runs. Bytecode is compiled once here and used by every copy of the app.
 */
export class BundleCompiler {
	private readonly compiling = new Map<string, Promise<string>>();
	private last: Promise<unknown> = Promise.resolve();

	constructor(private readonly options: BundleCompilerOptions) {}

	/** Returns the path of the bytecode for a bundle's source. */
	async compile(source: Readable, compiler: string): Promise<string> {
		await mkdir(this.options.cacheDir, { recursive: true });
		const input = join(this.options.cacheDir, `${randomUUID()}.js`);
		try {
			const hash = createHash('sha256').update(compiler);
			const hashing = new Transform({
				transform(chunk: Uint8Array, _encoding, done) {
					hash.update(chunk);
					done(null, chunk);
				},
			});
			await pipeline(source, hashing, createWriteStream(input));
			const output = join(this.options.cacheDir, `${hash.digest('hex')}.hbc`);
			if (await exists(output)) {
				const now = new Date();
				await utimes(output, now, now);
				return output;
			}
			const running = this.compiling.get(output) ?? this.enqueue(input, output, compiler);
			return await running;
		} finally {
			await rm(input, { force: true });
		}
	}

	/** One at a time: each takes a core and gigabytes of memory for a large app. */
	private enqueue(input: string, output: string, compiler: string): Promise<string> {
		const previous = this.last;
		const job = (async () => {
			await previous;
			const partial = `${output}.partial`;
			const args = ['-emit-binary', '-O0', '-g1', '-w', '-out', partial, input];
			assertSuccessful(await this.options.processRunner.run(compiler, args), 'Compiling the Metro bundle');
			await rename(partial, output);
			await this.prune();
			return output;
		})();
		this.compiling.set(output, job);
		this.last = (async () => {
			try {
				await job;
			} catch {
				// Whoever asked for this bundle gets the error. The next one is compiled all the same.
			} finally {
				this.compiling.delete(output);
			}
		})();
		return job;
	}

	private async prune(): Promise<void> {
		const names = (await readdir(this.options.cacheDir)).filter((name) => name.endsWith('.hbc'));
		const files = await Promise.all(
			names.map(async (name) => {
				const path = join(this.options.cacheDir, name);
				return { path, usedAt: (await stat(path)).mtimeMs };
			}),
		);
		files.sort((a, b) => b.usedAt - a.usedAt);
		await Promise.all(files.slice(KEPT_BUNDLES).map(({ path }) => rm(path, { force: true })));
	}
}

/** The Hermes compiler that belongs to a project's React Native. Another version's bytecode doesn't load. */
export async function findHermesCompiler(projectRoot: string): Promise<string> {
	const directory = PLATFORM_DIRECTORY[process.platform];
	if (!directory) throw new Error(`React Native has no Hermes compiler for ${process.platform}`);
	const reactNative = createRequire(join(projectRoot, 'package.json')).resolve('react-native/package.json');
	const candidates = [join(dirname(reactNative), 'sdks', 'hermesc', directory, 'hermesc')];
	try {
		const separate = createRequire(reactNative).resolve('hermes-compiler/package.json');
		candidates.unshift(join(dirname(separate), 'hermesc', directory, 'hermesc'));
	} catch {
		// Before 0.83 the compiler was part of the react-native package.
	}
	for (const candidate of candidates) {
		if (await exists(candidate)) return candidate;
	}
	throw new Error(`No Hermes compiler in ${projectRoot}. Open the session with compile: false to load the source.`);
}

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}
