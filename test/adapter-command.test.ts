import { describe, expect, it, vi } from 'vitest';
import { ArgentAdapter } from '../src/adapters/argent.js';
import { E2EAdapter } from '../src/adapters/e2e.js';
import type { ProcessResult, ProcessRunner } from '../src/process.js';
import type { JobRecord } from '../src/types.js';

function runner(): ProcessRunner & { calls: Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> } {
  const calls: Array<{ command: string; args: readonly string[]; env?: NodeJS.ProcessEnv }> = [];
  return {
    calls,
    run: vi.fn(async (command: string, args: readonly string[], options?: { env?: NodeJS.ProcessEnv }): Promise<ProcessResult> => {
      calls.push({ command, args, env: options?.env });
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    }),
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
      AGENT_DEVICE_SESSION: 'mobile-test-broker-emulator-5554',
      MOBILE_TEST_BROKER_DEVICE: 'emulator-5554',
      MOBILE_TEST_BROKER_PLATFORM: 'android',
      MOBILE_TEST_BROKER_APP: 'com.example.app',
      MOBILE_TEST_BROKER_ARTIFACT_DIR: '/tmp/job-1',
    });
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
    expect(processRunner.calls[0]!.env).toMatchObject({ ARGENT_SESSION: 'mobile-test-broker-emulator-5554' });
  });
});
