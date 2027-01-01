import { mkdir } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname } from 'node:path';

import { z } from 'zod';

import { SessionError, sessionRequestSchema, sessionScriptSchema, type SessionApi } from './sessions/types.js';
import { jobRequestSchema } from './types.js';

import type { JobQueue } from './job-queue.js';

const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/;
const MAX_WAIT_MS = 60_000;

export interface BrokerServerOptions {
	sessions?: SessionApi;
	/** Called once a client has asked the broker to end. */
	onShutdown?: () => void;
}

async function readJson(request: IncomingMessage): Promise<unknown> {
	let body = '';
	for await (const chunk of request) body += chunk;
	return body ? JSON.parse(body) : {};
}

function send(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
	response.end(JSON.stringify(body));
}

/** A web page can reach this port too. Browsers name the page in Origin, and a rebound domain in Host. */
function isLocalClient(request: IncomingMessage): boolean {
	return request.headers.origin === undefined && LOOPBACK_HOST.test(request.headers.host ?? '');
}

async function handleSessions(
	sessions: SessionApi,
	request: IncomingMessage,
	response: ServerResponse,
	url: URL,
): Promise<boolean> {
	const method = request.method ?? 'GET';
	if (url.pathname === '/sessions') {
		if (method === 'GET') send(response, 200, await sessions.list());
		else if (method === 'POST') {
			send(response, 202, await sessions.open(sessionRequestSchema.parse(await readJson(request))));
		} else return false;
		return true;
	}
	const match = /^\/sessions\/([^/]+)(?:\/(run|screenshot))?$/.exec(url.pathname);
	const name = match?.[1];
	if (!name) return false;
	const route = `${method} ${match[2] ?? ''}`.trim();
	if (route === 'GET') {
		const waitMs = Math.min(Number(url.searchParams.get('waitMs')) || 0, MAX_WAIT_MS);
		send(response, 200, await sessions.get(name, waitMs));
	} else if (route === 'DELETE') send(response, 200, await sessions.close(name));
	else if (route === 'POST run') {
		send(response, 200, await sessions.run(name, sessionScriptSchema.parse(await readJson(request))));
	} else if (route === 'POST screenshot') send(response, 200, await sessions.screenshot(name));
	else return false;
	return true;
}

export function createBrokerServer(queue: JobQueue, { sessions, onShutdown }: BrokerServerOptions = {}) {
	return createServer(async (request, response) => {
		try {
			const method = request.method ?? 'GET';
			const url = new URL(request.url ?? '/', 'http://127.0.0.1');
			if (!isLocalClient(request)) {
				send(response, 403, { error: 'Only programs on this machine may use DeviceDock' });
				return;
			}
			if (method === 'POST' && url.pathname === '/shutdown' && onShutdown) {
				response.once('finish', onShutdown);
				send(response, 202, { ok: true });
				return;
			}
			if (sessions && (await handleSessions(sessions, request, response, url))) return;
			if (method === 'GET' && url.pathname === '/health') {
				send(response, 200, { ok: true, service: 'devicedock' });
				return;
			}
			if (method === 'GET' && url.pathname === '/jobs') {
				send(response, 200, queue.list());
				return;
			}
			if (method === 'POST' && url.pathname === '/jobs') {
				const requestBody = jobRequestSchema.parse(await readJson(request));
				send(response, 202, queue.submit(requestBody));
				return;
			}
			const match = /^\/jobs\/([^/]+)(?:\/cancel)?$/.exec(url.pathname);
			if (match) {
				const jobId = match[1];
				if (!jobId) {
					send(response, 404, { error: 'Job not found' });
					return;
				}
				if (method === 'GET') {
					const job = queue.get(jobId);
					send(response, job ? 200 : 404, job ?? { error: 'Job not found' });
					return;
				}
				if (method === 'POST' && url.pathname.endsWith('/cancel')) {
					const job = queue.cancel(jobId);
					send(response, job ? 200 : 404, job ?? { error: 'Job not found' });
					return;
				}
			}
			send(response, 404, { error: 'Route not found' });
		} catch (error) {
			if (error instanceof z.ZodError) {
				send(response, 400, { error: z.prettifyError(error) });
				return;
			}
			const status = error instanceof SessionError ? error.status : error instanceof SyntaxError ? 400 : 500;
			send(response, status, { error: error instanceof Error ? error.message : String(error) });
		}
	});
}

export async function ensureArtifactRoot(path: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	await mkdir(path, { recursive: true });
}
