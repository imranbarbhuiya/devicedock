import type { ProcessRunner } from '../process.js';
import type { JobRecord, JobResult } from '../types.js';

export interface AdapterContext {
	job: JobRecord;
	artifactDir: string;
	signal: AbortSignal;
	processRunner: ProcessRunner;
}

export interface TestAdapter {
	readonly name: string;
	supports: (job: JobRecord) => boolean;
	run: (context: AdapterContext) => Promise<JobResult>;
}

export function assertSuccessful(
	result: { exitCode: number | null; signal: string | null; stderr: string },
	label: string,
): void {
	if (result.exitCode === 0) return;
	const detail = result.stderr.trim().slice(-2_000);
	throw new Error(
		`${label} failed with exit code ${result.exitCode ?? 'null'}${result.signal ? ` (${result.signal})` : ''}${detail ? `: ${detail}` : ''}`,
	);
}
