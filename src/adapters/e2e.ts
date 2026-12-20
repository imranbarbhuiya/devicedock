import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { assertSuccessful } from './types.js';

import type { TestAdapter } from './types.js';

export interface E2EAdapterOptions {
	executable?: string;
	cwd?: string;
	stateDir?: string;
	session?: string;
}

export class E2EAdapter implements TestAdapter {
	readonly name = 'e2e';

	constructor(private readonly options: E2EAdapterOptions = {}) {}

	supports(job: Parameters<TestAdapter['supports']>[0]): boolean {
		return job.kind === 'ui' || job.kind === 'semantic';
	}

	async run({ job, artifactDir, signal, processRunner }: Parameters<TestAdapter['run']>[0]) {
		if (!job.testFile) throw new Error('e2e jobs require testFile');
		const session = this.options.session ?? `devicedock-${job.device?.id ?? 'default'}`;
		const targetArgs = job.e2eTarget ? ['--target', job.e2eTarget] : [];
		const stateDir =
			this.options.stateDir ??
			process.env.DEVICEDOCK_AGENT_DEVICE_STATE_DIR ??
			join(homedir(), '.devicedock', 'agent-device');
		const result = await processRunner.run(
			this.options.executable ?? 'e2e',
			['run', job.testFile, '--workers', '1', ...targetArgs],
			{
				cwd: job.cwd ?? this.options.cwd,
				signal,
				artifactDir,
				env: {
					AGENT_DEVICE_SESSION: session,
					AGENT_DEVICE_STATE_DIR: stateDir,
					DEVICEDOCK_DEVICE: job.device?.id,
					DEVICEDOCK_PLATFORM: job.device?.platform,
					DEVICEDOCK_APP: job.app?.id,
					DEVICEDOCK_ARTIFACT_DIR: artifactDir,
				},
				killProcessGroup: true,
			},
		);
		assertSuccessful(result, 'e2e run');
		return {
			exitCode: result.exitCode ?? undefined,
			signal: result.signal ?? undefined,
			artifacts: [artifactDir],
			summary: 'e2e run completed',
		};
	}
}
