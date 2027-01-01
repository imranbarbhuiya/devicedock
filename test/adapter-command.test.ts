import { describe, expect, it, mock } from 'bun:test';

import { ArgentAdapter } from '../src/adapters/argent.js';
import { createCommandAdapter } from '../src/adapters/command.js';
import { E2EAdapter } from '../src/adapters/e2e.js';

import type { ProcessResult, ProcessRunner } from '../src/process.js';
import type { JobRecord } from '../src/types.js';

function runner(): ProcessRunner & {
	calls: { command: string; args: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv }[];
} {
	const calls: { command: string; args: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv }[] = [];
	return {
		calls,
		run: mock(
			async (
				command: string,
				args: readonly string[],
				options?: { cwd?: string; env?: NodeJS.ProcessEnv },
			): Promise<ProcessResult> => {
				calls.push({ command, args, cwd: options?.cwd, env: options?.env });
				return { exitCode: 0, signal: null, stdout: '', stderr: '' };
			},
		),
	};
}

const baseJob: JobRecord = {
	adapter: 'e2e',
	kind: 'ui',
	app: { platform: 'android', id: 'com.example.app' },
	device: { platform: 'android', id: 'emulator-5554' },
	testFile: 'tests/login.e2e.ts',
	id: 'job-1',
	resourceKey: 'device:android:emulator-5554',
	status: 'queued',
	submittedAt: new Date().toISOString(),
};

describe('external adapter command boundaries', () => {
	it('runs E2E with one worker and broker device context', async () => {
		const processRunner = runner();
		await new E2EAdapter({ executable: 'e2e' }).run({
			job: baseJob,
			artifactDir: '/tmp/job-1',
			signal: new AbortController().signal,
			processRunner,
		});

		expect(processRunner.calls[0]!).toMatchObject({
			command: 'e2e',
			args: ['run', 'tests/login.e2e.ts', '--workers', '1'],
		});
		expect(processRunner.calls[0]!.env).toMatchObject({
			AGENT_DEVICE_SESSION: 'devicedock-emulator-5554',
			DEVICEDOCK_DEVICE: 'emulator-5554',
			DEVICEDOCK_PLATFORM: 'android',
			DEVICEDOCK_APP: 'com.example.app',
			DEVICEDOCK_ARTIFACT_DIR: '/tmp/job-1',
		});
	});

	it('limits E2E to the submitted target platform', async () => {
		const processRunner = runner();
		await new E2EAdapter({ executable: 'e2e' }).run({
			job: { ...baseJob, e2eTarget: 'android' },
			artifactDir: '/tmp/job-target',
			signal: new AbortController().signal,
			processRunner,
		});

		expect(processRunner.calls[0]!.args).toEqual([
			'run',
			'tests/login.e2e.ts',
			'--workers',
			'1',
			'--target',
			'android',
		]);
	});

	it('runs from the submitted project directory', async () => {
		const processRunner = runner();
		await new E2EAdapter({ executable: 'e2e' }).run({
			job: { ...baseJob, cwd: '/tmp/project' },
			artifactDir: '/tmp/job-cwd',
			signal: new AbortController().signal,
			processRunner,
		});

		expect(processRunner.calls[0]!.cwd).toBe('/tmp/project');
	});

	it('runs Argent diagnostics with the per-device session', async () => {
		const processRunner = runner();
		await new ArgentAdapter({ executable: 'argent' }).run({
			job: {
				...baseJob,
				adapter: 'argent',
				kind: 'diagnostic',
				diagnosticTool: 'network',
				diagnosticArgs: ['--once'],
			},
			artifactDir: '/tmp/job-2',
			signal: new AbortController().signal,
			processRunner,
		});

		expect(processRunner.calls[0]!).toMatchObject({
			command: 'argent',
			args: ['run', 'network', '--once'],
		});
		expect(processRunner.calls[0]!.env).toMatchObject({ ARGENT_SESSION: 'devicedock-emulator-5554' });
	});

	it('supports a custom configured executable without changing the queue', async () => {
		const processRunner = runner();
		const adapter = createCommandAdapter({
			name: 'my-runner',
			executable: 'my-runner',
			buildArgs: (job) => ['run', job.testFile ?? '', '--device', job.device?.id ?? ''],
		});

		await adapter.run({
			job: { ...baseJob, adapter: 'my-runner' },
			artifactDir: '/tmp/job-custom',
			signal: new AbortController().signal,
			processRunner,
		});

		expect(processRunner.calls[0]!).toMatchObject({
			command: 'my-runner',
			args: ['run', 'tests/login.e2e.ts', '--device', 'emulator-5554'],
		});
	});
});
