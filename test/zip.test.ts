import { afterEach, describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ZipFile } from '../src/sessions/android/zip.js';

const folders: string[] = [];
afterEach(async () => {
	await Promise.all(folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })));
});

async function createFolder(): Promise<string> {
	const folder = await mkdtemp(join(tmpdir(), 'devicedock-zip-'));
	folders.push(folder);
	return folder;
}

/** Made by Python's zipfile to a pipe: a deflated and a stored entry, with their sizes after the data. */
const STREAMED =
	'UEsDBBQACAAIAAAAIQAAAAAAAAAAAAAAAAAKAAAAcGFja2VkLnR4dCtITM5OTVEoGKVQKQBQSwcIfDegWw0AAAAYAQAAUEsDBBQACAAAAAAAIQAAAAAAAAAAAAAAAAANAAAAbGliL3BsYWluLnR4dHBsYWluUEsHCM9iIBkFAAAABQAAAFBLAQIUAxQACAAIAAAAIQB8N6BbDQAAABgBAAAKAAAAAAAAAAAAAACAAQAAAABwYWNrZWQudHh0UEsBAhQDFAAIAAAAAAAhAM9iIBkFAAAABQAAAA0AAAAAAAAAAAAAAIABRQAAAGxpYi9wbGFpbi50eHRQSwUGAAAAAAIAAgBzAAAAhQAAAAAA';

describe('ZipFile', () => {
	test('reads both kinds of entries of an archive that was streamed', async () => {
		const path = join(await createFolder(), 'a.zip');
		await writeFile(path, Buffer.from(STREAMED, 'base64'));
		const zip = await ZipFile.open(path);
		expect((await zip.read('packed.txt')).toString()).toBe('packed '.repeat(40));
		expect((await zip.read('lib/plain.txt')).toString()).toBe('plain');
		await zip.close();
	});

	test('copies some entries and adds new ones', async () => {
		const folder = await createFolder();
		const path = join(folder, 'a.zip');
		await writeFile(path, Buffer.from(STREAMED, 'base64'));
		const source = await ZipFile.open(path);
		await source.copyTo(join(folder, 'b.zip'), (name) => !name.startsWith('lib/'), {
			'new.bin': Buffer.from([1, 2, 3]),
		});
		await source.close();
		const copy = await ZipFile.open(join(folder, 'b.zip'));
		expect(copy.entries.map(({ name }) => name)).toEqual(['packed.txt', 'new.bin']);
		expect((await copy.read('packed.txt')).toString()).toBe('packed '.repeat(40));
		expect(await copy.read('new.bin')).toEqual(Buffer.from([1, 2, 3]));
		await copy.close();
	});

	test('rejects what is no archive', async () => {
		const path = join(await createFolder(), 'a.zip');
		await writeFile(path, 'text');
		await expect(ZipFile.open(path)).rejects.toThrow('not an archive');
	});
});
