import { expect, test } from 'bun:test';

test('the built command starts with Node.js', async () => {
	const source = await Bun.file(new URL('../src/cli.ts', import.meta.url)).text();
	expect(source.startsWith('#!/usr/bin/env node\n')).toBe(true);
});
