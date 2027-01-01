import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { MetroFront } from './metro-front.js';
import { SessionError } from './types.js';

import type { BundleCompiler } from './bundle-compiler.js';
import type { AppHost } from './skyroom.js';
import type { ScriptResult, Session, SessionApi, SessionRequest, SessionScript } from './types.js';

export interface SessionManagerOptions {
	host: AppHost;
	compiler: BundleCompiler;
	screenshotRoot: string;
	/** How long an app may take to run its JavaScript once it has been given the address. */
	connectTimeoutMs?: number;
}

interface Entry {
	session: Session;
	controller: AbortController;
	front?: MetroFront;
	opening: Promise<void>;
}

/** Keeps the running copies of apps. Each has a name, data and a Metro front of its own, so all can be used at once. */
export class SessionManager implements SessionApi {
	private readonly entries = new Map<string, Entry>();
	/** Starting and stopping the host never overlap. */
	private hostReady?: Promise<void>;
	private screenshots = 0;

	constructor(private readonly options: SessionManagerOptions) {}

	async open(request: SessionRequest): Promise<Session> {
		const existing = this.entries.get(request.name);
		if (existing) {
			await this.refresh([existing]);
			if (existing.session.status === 'opening' || existing.session.status === 'ready') {
				throw new SessionError(409, `Session '${request.name}' is already ${existing.session.status}`);
			}
			await this.dispose(existing);
		}
		if (this.entries.has(request.name)) throw new SessionError(409, `Session '${request.name}' is already opening`);
		const session: Session = {
			name: request.name,
			status: 'opening',
			step: 'Starting',
			app: request.app,
			metro: request.metro,
			openedAt: new Date().toISOString(),
		};
		const entry: Entry = { session, controller: new AbortController(), opening: Promise.resolve() };
		this.entries.set(request.name, entry);
		entry.opening = this.start(entry, request);
		return { ...session };
	}

	async list(): Promise<Session[]> {
		const entries = [...this.entries.values()];
		await this.refresh(entries);
		return entries.map(({ session }) => ({ ...session }));
	}

	async get(name: string, waitMs = 0): Promise<Session> {
		const entry = this.find(name);
		if (waitMs > 0 && entry.session.status === 'opening') {
			const timer = new AbortController();
			await Promise.race([entry.opening, delay(waitMs, undefined, { signal: timer.signal }).catch(() => {})]);
			timer.abort();
		}
		await this.refresh([entry]);
		return { ...entry.session };
	}

	async run(name: string, { script = '', snapshot, timeoutMs }: SessionScript): Promise<ScriptResult> {
		return this.options.host.evaluate(await this.readyPid(name), script, { snapshot, timeoutMs });
	}

	async screenshot(name: string): Promise<{ path: string }> {
		const pid = await this.readyPid(name);
		const folder = join(this.options.screenshotRoot, name);
		await mkdir(folder, { recursive: true });
		this.screenshots += 1;
		const path = join(folder, `${Date.now()}-${this.screenshots}.png`);
		await this.options.host.screenshot(pid, path);
		return { path };
	}

	async close(name: string): Promise<Session> {
		const entry = this.find(name);
		await this.dispose(entry);
		return { ...entry.session, status: 'exited', step: undefined };
	}

	async closeAll(): Promise<void> {
		await Promise.all([...this.entries.values()].map((entry) => this.dispose(entry)));
		await this.hostReady;
	}

	private async start(entry: Entry, request: SessionRequest): Promise<void> {
		const { session, controller } = entry;
		const { host, compiler } = this.options;
		const { signal } = controller;
		try {
			// Apps that a crashed broker left behind have lost their Metro front.
			this.hostReady ??= this.stopHost();
			await this.hostReady;
			const { app, bundleId, scheme } = await host.prepareApp(request.app);
			session.bundleId = bundleId;
			if (request.metro && !scheme) {
				throw new Error(`${request.app} has no URL scheme, so it can't be pointed at Metro`);
			}
			const profile = `devicedock-${request.name}`;
			if (request.fresh) await host.deleteProfile(bundleId, profile);
			signal.throwIfAborted();

			if (request.metro) {
				entry.front = new MetroFront({
					metro: request.metro,
					compiler: request.compile === false ? undefined : compiler,
				});
				await entry.front.listen();
				session.step = 'Starting the app and preparing its bundle';
			}
			const launching = (async () => {
				const running = await host.launch({ app, profile, device: request.device, signal });
				session.pid = running.pid;
				session.log = running.log;
				return running.pid;
			})();
			// Whichever fails first ends the other.
			const [pid] = await Promise.all([launching, entry.front?.prepare(signal)]).catch(async (error: unknown) => {
				controller.abort();
				await launching.catch(() => {});
				throw error;
			});
			if (entry.front) {
				session.step = 'Loading the JavaScript';
				await host.openUrl(pid, launcherUrl(scheme ?? '', entry.front.url), signal);
				await this.connected(entry.front, pid, signal);
				await host.evaluate(pid, 'await app.waitForIdle()', { timeoutMs: 15_000 });
			}
			signal.throwIfAborted();
			session.status = 'ready';
			session.readyAt = new Date().toISOString();
		} catch (error) {
			session.status = 'failed';
			session.error = error instanceof Error ? error.message : String(error);
			await this.release(entry);
			this.stopUnusedHost();
		} finally {
			session.step = undefined;
		}
	}

	private async connected(front: MetroFront, pid: number, signal: AbortSignal): Promise<void> {
		const timeoutMs = this.options.connectTimeoutMs ?? 120_000;
		const done = new AbortController();
		const either = AbortSignal.any([signal, done.signal]);
		const watch = async () => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				await delay(1_000, undefined, { signal: either });
				if (!(await this.options.host.running()).has(pid)) {
					throw new Error('The app exited while it loaded its JavaScript');
				}
			}
			const { snapshot } = await this.options.host.evaluate(pid, '', { timeoutMs: 10_000 });
			throw new Error(
				`The app didn't run its JavaScript within ${timeoutMs / 1_000} s. Its screen:\n${snapshot ?? ''}`,
			);
		};
		try {
			await Promise.race([front.connected, watch()]);
		} finally {
			done.abort();
		}
	}

	private async refresh(entries: readonly Entry[]): Promise<void> {
		const ready = entries.filter(({ session }) => session.status === 'ready');
		if (ready.length === 0) return;
		const running = await this.options.host.running();
		for (const { session } of ready) {
			if (session.pid !== undefined && !running.has(session.pid)) session.status = 'exited';
		}
	}

	private async dispose(entry: Entry): Promise<void> {
		entry.controller.abort();
		await entry.opening;
		await this.release(entry);
		if (this.entries.get(entry.session.name) === entry) this.entries.delete(entry.session.name);
		this.stopUnusedHost();
		await this.hostReady;
	}

	/** SkyRoom's memory grows with every launch, so it ends with its last app. */
	private stopUnusedHost(): void {
		const isUsed = [...this.entries.values()].some(({ session }) => ['opening', 'ready'].includes(session.status));
		if (!isUsed) this.hostReady = this.stopHost(this.hostReady);
	}

	private async stopHost(after?: Promise<void>): Promise<void> {
		await after;
		try {
			await this.options.host.stop();
		} catch {
			// The next launch says what is wrong with the host.
		}
	}

	private async release(entry: Entry): Promise<void> {
		const { front, session } = entry;
		entry.front = undefined;
		await Promise.all([front?.close(), session.pid === undefined ? undefined : this.options.host.quit(session.pid)]);
	}

	private find(name: string): Entry {
		const entry = this.entries.get(name);
		if (!entry) throw new SessionError(404, `No session '${name}'`);
		return entry;
	}

	private async readyPid(name: string): Promise<number> {
		const { session } = this.find(name);
		if (session.status !== 'ready' || session.pid === undefined) {
			throw new SessionError(409, `Session '${name}' is ${session.status}${session.error ? `: ${session.error}` : ''}`);
		}
		return session.pid;
	}
}

function launcherUrl(scheme: string, metro: string): string {
	return `${scheme}://expo-development-client/?url=${encodeURIComponent(metro)}`;
}
