import { assertSuccessful } from './types.js';

import type { JobRecord } from '../types.js';
import type { TestAdapter } from './types.js';

export interface CommandAdapterOptions {
	name: string;
	executable: string;
	buildArgs: (job: JobRecord) => readonly string[];
	supports?: (job: JobRecord) => boolean;
	buildEnv?: (job: JobRecord, artifactDir: string) => NodeJS.ProcessEnv | undefined;
	cwd?: string;
	summary?: string | ((job: JobRecord) => string);
}

/**
 * Creates an adapter for a configured executable. The executable and argument
 * builder come from trusted DeviceDock configuration, never from a job body.
 */
export function createCommandAdapter(options: CommandAdapterOptions): TestAdapter {
	if (!options.name.trim()) throw new Error('Command adapter name must not be empty');
	if (!options.executable.trim()) throw new Error(`Command adapter '${options.name}' requires an executable`);

	return {
		name: options.name,
		supports: options.supports ?? (() => true),
		async run({ job, artifactDir, signal, processRunner }) {
			const result = await processRunner.run(options.executable, options.buildArgs(job), {
				cwd: job.cwd ?? options.cwd,
				signal,
				artifactDir,
				env: options.buildEnv?.(job, artifactDir),
				killProcessGroup: true,
			});
			assertSuccessful(result, `${options.name} run`);
			return {
				exitCode: result.exitCode ?? undefined,
				signal: result.signal ?? undefined,
				artifacts: [artifactDir],
				summary:
					typeof options.summary === 'function'
						? options.summary(job)
						: (options.summary ?? `${options.name} run completed`),
			};
		},
	};
}
