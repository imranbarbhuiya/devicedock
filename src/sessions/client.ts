import { spawn, type SpawnOptions } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { dirname } from 'node:path';
import process from 'node:process';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';

import { SessionError } from './types.js';

import type { ScriptResult, Session, SessionApi, SessionRequest, SessionScript } from './types.js';

const START_TIMEOUT_MS = 15_000;

export interface SessionClientOptions {
	port: number;
	/** Starts the broker when none runs. Without it, that is an error. */
	startBroker?: () => Promise<void>;
}

/** The sessions of a broker that runs on this machine, so every agent and terminal shares them. */
export class SessionClient implements SessionApi {
	constructor(private readonly options: SessionClientOptions) {}

	async open(request: SessionRequest): Promise<Session> {
		await this.ensureBroker();
		return this.call('POST', '/sessions', request);
	}

	async list(): Promise<Session[]> {
		return (await this.isRunning()) ? this.call('GET', '/sessions') : [];
	}

	async get(name: string, waitMs = 0): Promise<Session> {
		return this.call('GET', `/sessions/${encodeURIComponent(name)}?waitMs=${waitMs}`);
	}

	async run(name: string, script: SessionScript): Promise<ScriptResult> {
		return this.call('POST', `/sessions/${encodeURIComponent(name)}/run`, script);
	}

	async screenshot(name: string): Promise<{ path: string }> {
		return this.call('POST', `/sessions/${encodeURIComponent(name)}/screenshot`);
	}

	async close(name: string): Promise<Session> {
		return this.call('DELETE', `/sessions/${encodeURIComponent(name)}`);
	}

	/** Ends the broker and its apps. Returns whether one was running. */
	async shutdown(): Promise<boolean> {
		if (!(await this.isRunning())) return false;
		await this.call('POST', '/shutdown');
		// It goes on answering until every copy has ended, so that the next broker finds nothing of this one.
		while (await this.isRunning()) await delay(100);
		return true;
	}

	private async ensureBroker(): Promise<void> {
		if (await this.isRunning()) return;
		if (!this.options.startBroker) throw new Error(`No DeviceDock broker on port ${this.options.port}`);
		await this.options.startBroker();
		const deadline = Date.now() + START_TIMEOUT_MS;
		while (Date.now() < deadline) {
			await delay(100);
			if (await this.isRunning()) return;
		}
		throw new Error(`The DeviceDock broker didn't start on port ${this.options.port}`);
	}

	private async isRunning(): Promise<boolean> {
		try {
			const { service } = await this.send<{ service?: string }>('GET', '/health');
			if (service === 'devicedock') return true;
		} catch (error) {
			if (['ECONNREFUSED', 'ECONNRESET'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
		}
		throw new Error(`Port ${this.options.port} is used by another program. Set DEVICEDOCK_PORT to a free one.`);
	}

	/** Not fetch, which gives up on an answer after five minutes: a script may run for ten. */
	private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
		try {
			return await this.send<T>(method, path, body);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
			throw new SessionError(404, 'DeviceDock is not running, so no session is open');
		}
	}

	private async send<T>(method: string, path: string, body?: unknown): Promise<T> {
		const answer = await new Promise<{ status: number; body: string }>((resolve, reject) => {
			const request = httpRequest(
				{
					host: '127.0.0.1',
					port: this.options.port,
					method,
					path,
					headers: { 'content-type': 'application/json' },
				},
				(response) => {
					text(response).then((value) => resolve({ status: response.statusCode ?? 500, body: value }), reject);
				},
			);
			request.once('error', reject);
			request.end(body === undefined ? undefined : JSON.stringify(body));
		});
		const value: unknown = JSON.parse(answer.body);
		if (answer.status < 400) return value as T;
		const { error } = value as { error?: string };
		const status = ([400, 404, 409] as const).find((known) => known === answer.status) ?? 500;
		throw new SessionError(status, error ?? `DeviceDock answered ${answer.status}`);
	}
}

/** Starts a broker that outlives this process. */
export async function spawnBroker(script: string, logFile: string): Promise<void> {
	await mkdir(dirname(logFile), { recursive: true });
	const log = await open(logFile, 'a');
	try {
		const options: SpawnOptions = {
			cwd: dirname(logFile),
			detached: true,
			windowsHide: true,
			stdio: ['ignore', log.fd, log.fd],
		};
		spawn(process.execPath, [script, 'serve'], options).unref();
	} finally {
		await log.close();
	}
}
