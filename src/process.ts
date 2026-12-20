import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface ProcessRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  artifactDir?: string;
}

export interface ProcessResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

export interface ProcessRunner {
  run(command: string, args: readonly string[], options?: ProcessRunOptions): Promise<ProcessResult>;
}

const MAX_CAPTURE_BYTES = 1024 * 1024;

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
        env: { ...process.env, ...options.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk: Buffer) => { stdout = appendCapped(stdout, chunk); });
      child.stderr.on('data', (chunk: Buffer) => { stderr = appendCapped(stderr, chunk); });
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
        if (options.signal.aborted) child.kill('SIGTERM');
        else options.signal.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
      }
    });
  }
}
