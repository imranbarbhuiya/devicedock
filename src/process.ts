import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import process from 'node:process';

export interface ProcessRunOptions {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	/** Give the process only `env`, without the variables of this one. */
	cleanEnv?: boolean;
	signal?: AbortSignal;
	artifactDir?: string;
	killProcessGroup?: boolean;
}

export interface ProcessResult {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
}

export interface ProcessRunner {
	run: (command: string, args: readonly string[], options?: ProcessRunOptions) => Promise<ProcessResult>;
}

const MAX_CAPTURE_BYTES = 1_024 * 1_024;

function appendCapped(current: string, next: Buffer): string {
	if (Buffer.byteLength(current) >= MAX_CAPTURE_BYTES) return current;
	const remaining = MAX_CAPTURE_BYTES - Buffer.byteLength(current);
	return current + next.subarray(0, remaining).toString('utf8');
}

export class ChildProcessRunner implements ProcessRunner {
	async run(command: string, args: readonly string[], options: ProcessRunOptions = {}): Promise<ProcessResult> {
		if (options.artifactDir) await mkdir(options.artifactDir, { recursive: true });

		return new Promise<ProcessResult>((resolve, reject) => {
			const child = spawn(command, [...args], {
				cwd: options.cwd,
				env: options.cleanEnv ? options.env : { ...process.env, ...options.env },
				stdio: ['ignore', 'pipe', 'pipe'],
				detached: options.killProcessGroup === true,
				windowsHide: true,
			});

			let stdout = '';
			let stderr = '';
			child.stdout.on('data', (chunk: Buffer) => {
				stdout = appendCapped(stdout, chunk);
			});
			child.stderr.on('data', (chunk: Buffer) => {
				stderr = appendCapped(stderr, chunk);
			});
			child.once('error', reject);
			child.once('close', async (exitCode, signal) => {
				if (options.artifactDir) {
					await Promise.all([
						writeFile(join(options.artifactDir, 'stdout.log'), stdout),
						writeFile(join(options.artifactDir, 'stderr.log'), stderr),
					]);
				}
				resolve({ exitCode, signal, stdout, stderr });
			});

			if (options.signal) {
				const terminate = () => {
					if (options.killProcessGroup && child.pid) {
						try {
							process.kill(-child.pid, 'SIGTERM');
							return;
						} catch {
							// The group may have exited between the abort and the signal.
						}
					}
					child.kill('SIGTERM');
				};
				if (options.signal.aborted) terminate();
				else options.signal.addEventListener('abort', terminate, { once: true });
			}
		});
	}
}
