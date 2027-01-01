import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';

import { findHermesCompiler, type BundleCompiler } from './bundle-compiler.js';

import type { Duplex } from 'node:stream';

export interface MetroFrontOptions {
	metro: string;
	platform: 'android' | 'ios';
	/** Without one, the app gets the source. */
	compiler?: BundleCompiler;
}

interface Manifest {
	launchAsset?: { url?: string };
}

class MetroBuildError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/**
 * Stands between one copy of an app and its Metro server, on a port of its own. It hands out the compiled bundle, passes
 * everything else through, and tells when the app's JavaScript runs: that is when it connects for Fast Refresh.
 */
export class MetroFront {
	readonly connected: Promise<void>;
	private readonly metro: URL;
	private readonly server = createServer((request, response) => void this.handle(request, response));
	private readonly sockets = new Set<Duplex>();
	private markConnected: () => void = () => {};
	private entryPath?: string;
	private hermes?: string;

	constructor(private readonly options: MetroFrontOptions) {
		this.metro = new URL(options.metro);
		this.connected = new Promise((resolve) => {
			this.markConnected = resolve;
		});
		this.server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Uint8Array) =>
			this.tunnel(request, socket, head),
		);
	}

	get url(): string {
		return `http://127.0.0.1:${this.port}`;
	}

	async listen(): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			this.server.once('error', reject);
			this.server.listen(0, '127.0.0.1', resolve);
		});
	}

	get port(): number {
		return (this.server.address() as AddressInfo).port;
	}

	/** Has Metro build the bundle and compiles it, so the app doesn't wait for either. */
	async prepare(signal: AbortSignal): Promise<void> {
		const manifest = await this.get(
			'/',
			{ 'expo-platform': this.options.platform, accept: 'application/expo+json,application/json' },
			signal,
		);
		const body = await text(manifest);
		if (manifest.statusCode !== 200) throw new Error(`Metro answered ${manifest.statusCode}: ${body.slice(0, 500)}`);
		const entry = readEntry(body);
		if (!entry) throw new Error(`${this.options.metro} serves no Expo development manifest`);
		this.entryPath = entry.pathname;
		if (this.options.compiler) {
			this.hermes = await findHermesCompiler(await this.projectRoot(signal));
			await this.compiled(entry.pathname + entry.search, signal);
			return;
		}
		const bundle = await this.get(entry.pathname + entry.search, {}, signal);
		if (bundle.statusCode !== 200) {
			throw new Error(`Metro can't build the bundle: ${(await text(bundle)).slice(0, 2_000)}`);
		}
		for await (const _ of bundle);
	}

	async close(): Promise<void> {
		for (const socket of this.sockets) socket.destroy();
		if (!this.server.listening) return;
		await new Promise<void>((resolve) => {
			this.server.close(() => resolve());
			this.server.closeAllConnections();
		});
	}

	private async projectRoot(signal: AbortSignal): Promise<string> {
		const status = await this.get('/status', {}, signal);
		status.resume();
		const root = status.headers['x-react-native-project-root'];
		if (typeof root !== 'string') throw new Error(`${this.options.metro} doesn't say which project it serves`);
		return decodeURI(root);
	}

	/** Always asks Metro first, so a copy that starts after an edit has that edit. */
	private async compiled(path: string, signal?: AbortSignal): Promise<string> {
		const { compiler } = this.options;
		if (!compiler || !this.hermes) throw new Error('The front was not prepared');
		const source = await this.get(path, {}, signal);
		if (source.statusCode !== 200) throw new MetroBuildError(source.statusCode ?? 500, await text(source));
		return compiler.compile(source, this.hermes);
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		try {
			const url = new URL(request.url ?? '/', this.metro);
			if (
				this.hermes &&
				request.method === 'GET' &&
				url.pathname === this.entryPath &&
				url.searchParams.get('modulesOnly') !== 'true'
			) {
				const path = await this.compiled(url.pathname + url.search);
				response.writeHead(200, {
					'content-type': 'application/javascript',
					'content-length': (await stat(path)).size,
				});
				await pipeline(createReadStream(path), response);
				return;
			}
			await this.forward(request, response, url.pathname === '/');
		} catch (error) {
			if (response.headersSent) {
				response.destroy();
				return;
			}
			const known = error instanceof MetroBuildError;
			response.writeHead(known ? error.status : 502, { 'content-type': known ? 'application/json' : 'text/plain' });
			response.end(error instanceof Error ? error.message : String(error));
		}
	}

	private async forward(request: IncomingMessage, response: ServerResponse, isManifest: boolean): Promise<void> {
		const headers = { ...request.headers, host: this.metro.host };
		if (isManifest) delete headers['accept-encoding'];
		const answer = await new Promise<IncomingMessage>((resolve, reject) => {
			const upstream = httpRequest(
				{ host: this.metro.hostname, port: this.metro.port, path: request.url, method: request.method, headers },
				resolve,
			);
			upstream.once('error', reject);
			response.once('close', () => upstream.destroy());
			request.pipe(upstream);
		});
		if (!isManifest) {
			response.writeHead(answer.statusCode ?? 502, answer.headers);
			await pipeline(answer, response);
			return;
		}
		// Every address of Metro in the manifest becomes this front's, whichever host name Metro gave itself.
		const ownHost = new URL(this.url).host;
		const body = (await text(answer)).replaceAll(new RegExp(`[\\w.-]+:${this.metro.port || 80}\\b`, 'g'), ownHost);
		const { 'content-length': _length, 'transfer-encoding': _encoding, ...rest } = answer.headers;
		response.writeHead(answer.statusCode ?? 502, rest);
		response.end(body);
	}

	private tunnel(request: IncomingMessage, client: Duplex, head: Uint8Array): void {
		const upstream: Socket = connect(Number(this.metro.port || 80), this.metro.hostname, () => {
			const lines = [`${request.method} ${request.url} HTTP/1.1`];
			for (let index = 0; index < request.rawHeaders.length; index += 2) {
				const name = request.rawHeaders[index] ?? '';
				const lower = name.toLowerCase();
				const value = request.rawHeaders[index + 1] ?? '';
				if (lower === 'host') lines.push(`${name}: ${this.metro.host}`);
				else if (lower === 'origin') lines.push(`${name}: ${this.metro.origin}`);
				else lines.push(`${name}: ${value}`);
			}
			upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
			upstream.write(head);
			upstream.pipe(client);
			client.pipe(upstream);
			if (new URL(request.url ?? '/', this.metro).pathname === '/hot') this.markConnected();
		});
		for (const [socket, other] of [
			[client, upstream],
			[upstream, client],
		] as const) {
			this.sockets.add(socket);
			socket.on('error', () => other.destroy());
			socket.once('close', () => {
				this.sockets.delete(socket);
				other.destroy();
			});
		}
	}

	/** Without a time limit: the first bundle of a large app takes minutes. */
	private get(path: string, headers: Record<string, string>, signal?: AbortSignal): Promise<IncomingMessage> {
		return new Promise((resolve, reject) => {
			httpRequest(new URL(path, this.metro), { headers, signal }, resolve)
				.once('error', (error: NodeJS.ErrnoException) =>
					reject(error.code === 'ECONNREFUSED' ? new Error(`No Metro server at ${this.options.metro}`) : error),
				)
				.end();
		});
	}
}

/** The manifest is JSON, or one part of a multipart answer. */
function readEntry(body: string): URL | undefined {
	const start = body.indexOf('{');
	const line = body.slice(start).split('\r\n--')[0] ?? '';
	try {
		const url = (JSON.parse(line) as Manifest).launchAsset?.url;
		return url ? new URL(url) : undefined;
	} catch {
		return undefined;
	}
}
