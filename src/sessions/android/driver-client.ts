import { connect, type Socket } from 'node:net';
import { createInterface } from 'node:readline';

import type { RawNode, RawWindow } from './screen.js';

interface Commands {
	open: { request: { name: string; width: number; height: number; density: number }; value: number };
	close: { request: { display: number }; value: true };
	tree: { request: { display: number; all: boolean }; value: RawWindow[] };
	/** Null when the element has gone. */
	bounds: { request: { display: number; ref: number }; value: RawNode['bounds'] | null };
	gesture: { request: { display: number; path: [x: number, y: number, atMs: number][] }; value: true };
	key: { request: { display: number; code: number; meta?: number }; value: true };
	setText: { request: { display: number; ref: number; text: string }; value: boolean };
	type: { request: { display: number; text: string }; value: true };
	act: { request: { display: number; ref: number; action: number }; value: boolean };
	idle: { request: { display: number; quiet: number; timeout: number }; value: boolean };
	screenshot: { request: { display: number; width: number; height: number }; value: string };
}

interface Pending {
	resolve: (value: never) => void;
	reject: (error: Error) => void;
}

/** One connection to the driver in the emulator. It answers in the order of the requests. */
export class DriverClient {
	private readonly pending: Pending[] = [];
	private gone?: Error;

	private constructor(private readonly socket: Socket) {
		const end = (error: Error) => {
			this.gone ??= error;
			for (const { reject } of this.pending.splice(0)) reject(this.gone);
		};
		socket.on('error', end);
		socket.on('close', () => end(new Error('The Android emulator closed the connection')));
		createInterface({ input: socket }).on('line', (line) => {
			const next = this.pending.shift();
			const { value, error } = JSON.parse(line) as { value: never; error?: string };
			if (error === undefined) next?.resolve(value);
			else next?.reject(new Error(error));
		});
	}

	static async connect(port: number): Promise<DriverClient> {
		const socket = connect(port, '127.0.0.1');
		await new Promise<void>((resolve, reject) => {
			socket.once('connect', resolve);
			socket.once('error', reject);
		});
		return new DriverClient(socket);
	}

	async send<Name extends keyof Commands>(
		command: Name,
		request: Commands[Name]['request'],
	): Promise<Commands[Name]['value']> {
		if (this.gone) throw this.gone;
		return new Promise((resolve, reject) => {
			this.pending.push({ resolve, reject });
			this.socket.write(`${JSON.stringify({ command, ...request })}\n`);
		});
	}

	close(): void {
		this.socket.destroy();
	}
}
