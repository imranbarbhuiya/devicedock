import { readFile } from 'node:fs/promises';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

import { sessionNameSchema, sessionRequestSchema, sessionScriptSchema, type SessionApi } from './sessions/types.js';
import { jobRequestSchema } from './types.js';

import type { JobQueue } from './job-queue.js';

function toolResult(value: unknown) {
	return {
		content: [{ type: 'text' as const, text: JSON.stringify(value) }],
		structuredContent: value as Record<string, unknown>,
	};
}

export function createBrokerMcpServer(queue: JobQueue, sessions?: SessionApi): McpServer {
	const server = new McpServer({ name: 'devicedock', version: '0.4.0' });

	server.registerTool(
		'submit_mobile_test',
		{
			title: 'Submit mobile test',
			description:
				'Submit a mobile test job. The call returns immediately with a job ID. UI and semantic jobs are serialized per device.',
			inputSchema: jobRequestSchema,
		},
		async (input) => toolResult(queue.submit(input)),
	);

	server.registerTool(
		'get_mobile_test_status',
		{
			title: 'Get mobile test status',
			description: 'Read the current status and result for a submitted mobile test job.',
			inputSchema: { jobId: z.string().min(1) },
		},
		async ({ jobId }) => {
			const job = queue.get(jobId);
			return job
				? toolResult(job)
				: { content: [{ type: 'text' as const, text: `Unknown job '${jobId}'` }], isError: true };
		},
	);

	server.registerTool(
		'cancel_mobile_test',
		{
			title: 'Cancel mobile test',
			description: 'Cancel a queued or running mobile test job and release its worker when the process exits.',
			inputSchema: { jobId: z.string().min(1) },
		},
		async ({ jobId }) => {
			const job = queue.cancel(jobId);
			return job
				? toolResult(job)
				: { content: [{ type: 'text' as const, text: `Unknown job '${jobId}'` }], isError: true };
		},
	);

	server.registerTool(
		'list_mobile_tests',
		{
			title: 'List mobile tests',
			description: 'List submitted mobile test jobs and their current statuses.',
			inputSchema: {},
		},
		async () => toolResult({ jobs: queue.list() }),
	);

	if (sessions) registerSessionTools(server, sessions);
	return server;
}

/** Longer than most of the wait for a large app, and shorter than clients allow a tool to take. */
const OPEN_WAIT_MS = 45_000;

function registerSessionTools(server: McpServer, sessions: SessionApi): void {
	const name = sessionNameSchema;

	server.registerTool(
		'open_app_session',
		{
			title: 'Open an app session',
			description:
				'Open your own running copy of an iOS or Android app, next to those of other agents. Nobody shares a screen or waits for a device. It has its own data and sign-in, and with a Metro address it loads your JavaScript and takes Fast Refresh. If the status is still "opening", call get_app_session until it is "ready".',
			inputSchema: sessionRequestSchema,
		},
		async (request) => {
			await sessions.open(request);
			return toolResult(await sessions.get(request.name, OPEN_WAIT_MS));
		},
	);

	server.registerTool(
		'get_app_session',
		{
			title: 'Get an app session',
			description: 'Read the status of an app session. Waits up to 45 seconds while it opens.',
			inputSchema: { name },
		},
		async (input) => toolResult(await sessions.get(input.name, OPEN_WAIT_MS)),
	);

	server.registerTool(
		'run_in_app_session',
		{
			title: 'Use an app session',
			description: `Read and drive the app with a JavaScript API modeled on Playwright's. An empty script returns the screen as text.
Find elements with app.getByTestId("id"), app.getByRole("button", { name: "Save", exact: true }), app.getByText("…") or app.ref("e12") from the last snapshot. Act with tap(), fill("text"), type("text"), longPress() and swipe("left"), and check with await expect(locator).toBeVisible(). Actions wait for their element, so don't sleep. Await every call, and return a value to get it back.`,
			inputSchema: { name, ...sessionScriptSchema.shape },
		},
		async ({ name: session, ...script }) => {
			const result = await sessions.run(session, script);
			return { ...toolResult(result), isError: !result.ok };
		},
	);

	server.registerTool(
		'screenshot_app_session',
		{
			title: 'Screenshot an app session',
			description: 'Take a picture of the app. One pixel is one point of app.tap(x, y).',
			inputSchema: { name },
		},
		async (input) => {
			const { path } = await sessions.screenshot(input.name);
			return {
				content: [
					{ type: 'image' as const, data: await readFile(path, 'base64'), mimeType: 'image/png' },
					{ type: 'text' as const, text: path },
				],
			};
		},
	);

	server.registerTool(
		'close_app_session',
		{
			title: 'Close an app session',
			description: 'Close your copy of the app when you are done. Its data stays for the next time you use the name.',
			inputSchema: { name },
		},
		async (input) => toolResult(await sessions.close(input.name)),
	);

	server.registerTool(
		'list_app_sessions',
		{
			title: 'List app sessions',
			description: 'List the open copies, including those of other agents. Leave theirs alone.',
			inputSchema: {},
		},
		async () => toolResult({ sessions: await sessions.list() }),
	);
}

export async function runBrokerMcp(queue: JobQueue, sessions?: SessionApi): Promise<void> {
	const server = createBrokerMcpServer(queue, sessions);
	await server.connect(new StdioServerTransport());
}
