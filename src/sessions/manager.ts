import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { MetroFront } from './metro-front.js';
import { SessionError } from './types.js';

import type { BundleCompiler } from './bundle-compiler.js';
import type { AppHost } from './host.js';
import type { ScriptResult, Session, SessionApi, SessionRequest, SessionScript } from './types.js';

export interface SessionManagerOptions {
	hosts: readonly AppHost[];
	compiler: BundleCompiler;
	screenshotRoot: string;
	/** How long an app may take to run its JavaScript once it has been given the address. */
	connectTimeoutMs?: number;
}

interface Entry {
	session: Session;
	host: HostControl;
	/** What the host calls the running app. */
	id?: string;
	controller: AbortController;
	front?: MetroFront;
	opening: Promise<void>;
}

/** Starting and stopping a host never overlap. */
class HostControl {
	private ready?: Promise<void>;

	constructor(readonly app: AppHost) {}

	/** Apps that a crashed broker left behind have lost their Metro front, so the first use ends them. */
	async prepare(): Promise<void> {
		this.ready ??= this.end();
		await this.ready;
	}

	stop(): void {
		this.ready = this.end(this.ready);
	}

	async settled(): Promise<void> {
		await this.ready;
	}

	private async end(after?: Promise<void>): Promise<void> {
		await after;
		try {
			await this.app.stop();
		} catch {
			// The next launch says what is wrong with the host.
		}
	}
}

/** Keeps the running copies of apps. Each has a name, data and a Metro front of its own, so all can be used at once. */
export class SessionManager implements SessionApi {
	private readonly entries = new Map<string, Entry>();
	private readonly hosts: readonly HostControl[];
	private screenshots = 0;
	private isClosing = false;

	constructor(private readonly options: SessionManagerOptions) {
		this.hosts = options.hosts.map((host) => new HostControl(host));
	}

	async open(request: SessionRequest): Promise<Session> {
		if (this.isClosing) throw new SessionError(409, 'DeviceDock is stopping. Try again in a moment.');
		const host = this.hosts.find(({ app }) => app.accepts(request.app));
		if (!host) throw new SessionError(400, `${request.app} is not an .app, .ipa or .apk`);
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
			platform: host.app.platform,
			metro: request.metro,
			openedAt: new Date().toISOString(),
		};
		const entry: Entry = { session, host, controller: new AbortController(), opening: Promise.resolve() };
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
		const { host, id } = this.ready(name);
		return host.app.evaluate(id, script, { snapshot, timeoutMs });
	}

	async screenshot(name: string): Promise<{ path: string }> {
		const { host, id } = this.ready(name);
		const folder = join(this.options.screenshotRoot, name);
		await mkdir(folder, { recursive: true });
		this.screenshots += 1;
		const path = join(folder, `${Date.now()}-${this.screenshots}.png`);
		await host.app.screenshot(id, path);
		return { path };
	}

	async close(name: string): Promise<Session> {
		const entry = this.find(name);
		await this.dispose(entry);
		return { ...entry.session, status: 'exited', step: undefined };
	}

	async closeAll(): Promise<void> {
		this.isClosing = true;
		await Promise.all([...this.entries.values()].map((entry) => this.dispose(entry)));
		await Promise.all(this.hosts.map(async (host) => host.settled()));
	}

	private async start(entry: Entry, request: SessionRequest): Promise<void> {
		const { session, controller } = entry;
		const { compiler } = this.options;
		const host = entry.host.app;
		const { signal } = controller;
		try {
			await entry.host.prepare();
			const { app, bundleId, scheme } = await host.prepareApp(request.app);
			session.bundleId = bundleId;
			if (request.metro && !scheme) {
				throw new Error(`${request.app} has no URL scheme, so it can't be pointed at Metro`);
			}
			const profile = request.name;
			if (request.fresh) await host.deleteProfile(bundleId, profile);
			signal.throwIfAborted();

			if (request.metro) {
				entry.front = new MetroFront({
					metro: request.metro,
					platform: host.platform,
					compiler: request.compile === false ? undefined : compiler,
				});
				await entry.front.listen();
				session.step = 'Starting the app and preparing its bundle';
			}
			const launching = (async () => {
				const running = await host.launch({
					app,
					profile,
					device: request.device,
					ports: [...(entry.front ? [entry.front.port] : []), ...(request.ports ?? [])],
					isFromMetro: entry.front !== undefined,
					signal,
				});
				entry.id = running.id;
				session.pid = running.pid;
				session.log = running.log;
				return running.id;
			})();
			// Whichever fails first ends the other.
			const [id] = await Promise.all([launching, entry.front?.prepare(signal)]).catch(async (error: unknown) => {
				controller.abort();
				await launching.catch(() => {});
				throw error;
			});
			if (entry.front) {
				session.step = 'Loading the JavaScript';
				await host.openMetro(id, scheme ?? '', entry.front.url, signal);
				await this.connected(entry.front, host, id, signal);
			}
			await host.settle(id);
			signal.throwIfAborted();
			session.status = 'ready';
			session.readyAt = new Date().toISOString();
		} catch (error) {
			session.status = 'failed';
			session.error = error instanceof Error ? error.message : String(error);
			await this.release(entry);
			this.stopUnused(entry.host);
		} finally {
			session.step = undefined;
		}
	}

	private async connected(front: MetroFront, host: AppHost, id: string, signal: AbortSignal): Promise<void> {
		const timeoutMs = this.options.connectTimeoutMs ?? 120_000;
		const done = new AbortController();
		const either = AbortSignal.any([signal, done.signal]);
		const watch = async () => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				await delay(1_000, undefined, { signal: either });
				if (!(await host.running()).has(id)) {
					throw new Error('The app exited while it loaded its JavaScript');
				}
			}
			const { snapshot } = await host.evaluate(id, '', { timeoutMs: 10_000 });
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
		await Promise.all(
			this.hosts.map(async (host) => {
				const own = ready.filter((entry) => entry.host === host);
				if (own.length === 0) return;
				const running = await host.app.running();
				for (const { id, session } of own) if (id !== undefined && !running.has(id)) session.status = 'exited';
			}),
		);
	}

	private async dispose(entry: Entry): Promise<void> {
		entry.controller.abort();
		await entry.opening;
		await this.release(entry);
		if (this.entries.get(entry.session.name) === entry) this.entries.delete(entry.session.name);
		this.stopUnused(entry.host);
		await entry.host.settled();
	}

	/** A host takes memory of its own, so it ends with its last app. */
	private stopUnused(host: HostControl): void {
		const isUsed = [...this.entries.values()].some(
			(entry) => entry.host === host && ['opening', 'ready'].includes(entry.session.status),
		);
		if (!isUsed) host.stop();
	}

	private async release(entry: Entry): Promise<void> {
		const { front, host, id } = entry;
		entry.front = undefined;
		await Promise.all([front?.close(), id === undefined ? undefined : host.app.quit(id)]);
	}

	private find(name: string): Entry {
		const entry = this.entries.get(name);
		if (!entry) throw new SessionError(404, `No session '${name}'`);
		return entry;
	}

	private ready(name: string): { host: HostControl; id: string } {
		const { session, host, id } = this.find(name);
		if (session.status !== 'ready' || id === undefined) {
			throw new SessionError(409, `Session '${name}' is ${session.status}${session.error ? `: ${session.error}` : ''}`);
		}
		return { host, id };
	}
}
