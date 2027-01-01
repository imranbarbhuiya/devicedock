import { isAbsolute } from 'node:path';

import { z } from 'zod';

export const sessionNameSchema = z
	.string()
	.regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'Use 1 to 40 lowercase letters, digits and dashes');

export const sessionRequestSchema = z.object({
	name: sessionNameSchema.describe('Your name for this copy. Reusing one later brings back its data and sign-in.'),
	app: z
		.string()
		.refine(isAbsolute, 'Use an absolute path')
		.describe(
			'Absolute path of an iOS .app or .ipa, a simulator build or a development build for a device, or of an Android .apk.',
		),
	metro: z
		.url({ protocol: /^http$/ })
		.optional()
		.describe('Address of the Metro server to load JavaScript from, such as http://127.0.0.1:8081.'),
	device: z
		.string()
		.min(1)
		.optional()
		.describe('iOS: a device type, such as "iPhone 18 Pro". Android: the size in points, such as "412x915".'),
	ports: z
		.array(z.number().int().min(1).max(65_535))
		.max(20)
		.optional()
		.describe(
			"Android only: ports of this Mac that the app connects to at localhost, such as its API's. Metro's needs no mention, and iOS apps reach every port.",
		),
	fresh: z.boolean().optional().describe('Start without the data saved under this name.'),
	compile: z
		.boolean()
		.optional()
		.describe('Compile the Metro bundle once for all copies, which halves the memory of each. On by default.'),
});

export const sessionScriptSchema = z.object({
	script: z.string().default('').describe('JavaScript to run in the app. Empty only reads the screen.'),
	snapshot: z.boolean().optional().describe('Also return the screen as text after the script.'),
	timeoutMs: z.number().int().positive().max(600_000).optional(),
});

export type SessionRequest = z.infer<typeof sessionRequestSchema>;
export type SessionScript = z.input<typeof sessionScriptSchema>;
export type SessionStatus = 'opening' | 'ready' | 'failed' | 'exited';

export interface Session {
	name: string;
	status: SessionStatus;
	/** What an opening session is doing now. */
	step?: string;
	app: string;
	platform: 'android' | 'ios';
	metro?: string;
	bundleId?: string;
	pid?: number;
	log?: string;
	openedAt: string;
	readyAt?: string;
	error?: string;
}

export interface ScriptResult {
	ok: boolean;
	value?: unknown;
	console?: unknown;
	warnings?: unknown;
	snapshot?: string;
	error?: string;
}

/** What the HTTP server, the MCP server and the CLI use: the broker's own sessions, or a running broker's. */
export interface SessionApi {
	open: (request: SessionRequest) => Promise<Session>;
	list: () => Promise<Session[]>;
	get: (name: string, waitMs?: number) => Promise<Session>;
	run: (name: string, script: SessionScript) => Promise<ScriptResult>;
	screenshot: (name: string) => Promise<{ path: string }>;
	close: (name: string) => Promise<Session>;
}

export class SessionError extends Error {
	override readonly name = 'SessionError';

	constructor(
		readonly status: 400 | 404 | 409 | 500,
		message: string,
	) {
		super(message);
	}
}
