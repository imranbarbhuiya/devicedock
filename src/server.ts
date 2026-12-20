import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { jobRequestSchema } from './types.js';
import type { JobQueue } from './job-queue.js';

async function readJson(request: IncomingMessage): Promise<unknown> {
  let body = '';
  for await (const chunk of request) body += chunk;
  return body ? JSON.parse(body) : {};
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

export function createBrokerServer(queue: JobQueue) {
  return createServer(async (request, response) => {
    try {
      const method = request.method ?? 'GET';
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      if (method === 'GET' && url.pathname === '/health') {
        send(response, 200, { ok: true, service: 'mobile-test-broker' });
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
      const match = url.pathname.match(/^\/jobs\/([^/]+)(?:\/cancel)?$/);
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
      const status = error instanceof SyntaxError || error instanceof Error && error.name === 'ZodError' ? 400 : 500;
      send(response, status, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

export async function ensureArtifactRoot(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await mkdir(path, { recursive: true });
}
