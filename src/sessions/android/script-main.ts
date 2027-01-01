import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';

import { DriverClient } from './driver-client.js';
import { App } from './script-api.js';
import { expect } from './script-expect.js';

import type { ScriptResult } from '../types.js';

export interface ScriptJob {
	port: number;
	display: number;
	scale: number;
	width: number;
	height: number;
	script: string;
	snapshot: boolean;
}

type Script = (...values: unknown[]) => Promise<unknown>;

const AsyncFunction = (async () => {}).constructor as new (...names: string[]) => Script;
const NAMES = ['app', 'page', 'expect', 'sleep', 'console'];

/** An expression has its own value. Anything longer returns one. */
function compile(script: string): Script {
	try {
		return new AsyncFunction(...NAMES, `return (${script.trim().replace(/;$/, '')}\n);`);
	} catch {
		return new AsyncFunction(...NAMES, script);
	}
}

async function run(job: ScriptJob): Promise<ScriptResult> {
	const driver = await DriverClient.connect(job.port);
	const app = new App(driver, job.display, job.scale, { width: job.width, height: job.height });
	const lines: string[] = [];
	const print = (...values: unknown[]) => {
		lines.push(values.map((value) => (typeof value === 'string' ? value : inspect(value))).join(' '));
	};
	const result: ScriptResult = { ok: true };
	try {
		if (job.script.trim()) {
			const log = { log: print, info: print, warn: print, error: print };
			result.value = await compile(job.script)(app, app, expect, delay, log);
		}
	} catch (error) {
		result.ok = false;
		result.error = error instanceof Error ? error.message : String(error);
	}
	if (lines.length > 0) result.console = lines;
	try {
		// A failed script always shows the screen: that is what the next step depends on.
		if (job.snapshot || !job.script.trim() || !result.ok) result.snapshot = await app.snapshot();
	} catch (error) {
		result.ok = false;
		result.error ??= error instanceof Error ? error.message : String(error);
	}
	driver.close();
	return result;
}

const result = await run(JSON.parse(process.argv[2] ?? '') as ScriptJob);
process.stdout.write(JSON.stringify(result), () => process.exit());
