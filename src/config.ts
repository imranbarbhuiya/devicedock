import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { AgentDeviceAdapter, ArgentAdapter, E2EAdapter, FakeAdapter } from './adapters/index.js';

import type { TestAdapter } from './adapters/types.js';

export interface DeviceDockConfig {
	adapters?: readonly TestAdapter[];
}

export function createDefaultAdapters(): TestAdapter[] {
	return [new AgentDeviceAdapter(), new E2EAdapter(), new ArgentAdapter(), new FakeAdapter()];
}

export function combineAdapters(...groups: readonly TestAdapter[][]): TestAdapter[] {
	const adapters: TestAdapter[] = [];
	const names = new Set<string>();
	for (const group of groups) {
		for (const adapter of group) {
			if (names.has(adapter.name)) throw new Error(`Duplicate adapter name '${adapter.name}'`);
			names.add(adapter.name);
			adapters.push(adapter);
		}
	}
	return adapters;
}

export async function loadAdapters(configPath?: string): Promise<TestAdapter[]> {
	const resolvedPath = configPath ?? process.env.DEVICEDOCK_CONFIG;
	if (!resolvedPath) return createDefaultAdapters();

	const loaded = await import(pathToFileURL(resolve(resolvedPath)).href);
	const config = (loaded.default ?? loaded) as DeviceDockConfig;
	if (!Array.isArray(config.adapters)) {
		throw new TypeError(`DeviceDock config '${resolvedPath}' must export an adapters array`);
	}
	return combineAdapters(createDefaultAdapters(), [...config.adapters]);
}
