import { describe, expect, test } from 'bun:test';
import { Buffer } from 'node:buffer';
import { readFile } from 'node:fs/promises';

import { readManifest, renameManifest, renameResources } from '../src/sessions/android/manifest.js';

/** AndroidManifest.source.xml, compiled with aapt2. */
const fixture = await readFile(new URL('fixtures/AndroidManifest.xml', import.meta.url));

describe('Android manifest', () => {
	test('reads the application ID and the schemes that open the app, but not those of other apps', () => {
		expect(readManifest(fixture)).toEqual({ applicationId: 'com.example.app', schemes: ['example', 'exp+example'] });
	});

	test('moves names that must be unique on a device, and leaves classes and other apps alone', () => {
		const renamed = renameManifest(fixture, 'com.example.app.dd_one');
		expect(readManifest(renamed)).toEqual({ ...readManifest(fixture), applicationId: 'com.example.app.dd_one' });
		const names = strings(renamed);
		expect(names).toContain('com.example.app.dd_one.PRIVATE');
		expect(names).toContain('com.example.app.dd_one.main');
		expect(names).toContain('com.example.app.dd_one.files;com.example.apple.files');
		expect(names.filter((name) => name.includes('dd_one')).toSorted((a, b) => a.localeCompare(b))).toEqual([
			'com.example.app.dd_one',
			'com.example.app.dd_one.files;com.example.apple.files',
			'com.example.app.dd_one.main',
			'com.example.app.dd_one.PRIVATE',
		]);
		expect(renamed.readUInt32LE(4)).toBe(renamed.length);
	});

	test('renames the resource table only where it has the name of the app', () => {
		const table = resourceTable(['com.example.app', 'com.other']);
		const renamed = renameResources(table, 'com.example.app', 'com.example.app.dd_one');
		expect(renamed).toEqual(resourceTable(['com.example.app.dd_one', 'com.other']));
		expect(() => renameResources(table, 'com.example.app', 'x'.repeat(200))).toThrow('too long');
	});

	test('rejects what is no compiled manifest', () => {
		expect(() => readManifest(Buffer.from('<manifest package="com.example.app"/>'))).toThrow('not a compiled manifest');
	});
});

/** The pool comes right after the file's header, in UTF-16 here. */
function strings(manifest: Buffer): string[] {
	const pool = 8;
	const count = manifest.readUInt32LE(pool + 8);
	const start = pool + manifest.readUInt32LE(pool + 20);
	return Array.from({ length: count }, (_, index) => {
		const at = start + manifest.readUInt32LE(pool + 28 + index * 4);
		return manifest.toString('utf16le', at + 2, at + 2 + manifest.readUInt16LE(at) * 2);
	});
}

function resourceTable(packages: string[]): Buffer {
	const chunks = packages.map((name) => {
		const chunk = Buffer.alloc(288);
		chunk.writeUInt16LE(0x02_00, 0);
		chunk.writeUInt16LE(288, 2);
		chunk.writeUInt32LE(chunk.length, 4);
		chunk.write(name, 12, 'utf16le');
		return chunk;
	});
	const header = Buffer.alloc(12);
	header.writeUInt16LE(0x00_02, 0);
	header.writeUInt16LE(12, 2);
	header.writeUInt32LE(12 + 288 * packages.length, 4);
	return Buffer.concat([header, ...chunks]);
}
