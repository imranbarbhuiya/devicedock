import { describe, expect, it, vi } from 'vitest';
import { AgentDeviceAdapter } from '../src/adapters/agent-device.js';
import type { ProcessRunner, ProcessResult } from '../src/process.js';
import type { JobRecord } from '../src/types.js';

const job: JobRecord = {
  adapter: 'agent-device',
  kind: 'ui',
  app: { platform: 'ios', id: 'com.example.app' },
  device: { platform: 'ios', id: 'sim-1' },
  id: 'job-1',
  resourceKey: 'device:ios:sim-1',
  status: 'queued',
  submittedAt: new Date().toISOString(),
};

function runner(results: ProcessResult[] = [{ exitCode: 0, signal: null, stdout: '', stderr: '' }]): ProcessRunner & { calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    run: vi.fn(async (command: string, args: readonly string[]) => {
      calls.push([command, ...args]);
      return results.shift() ?? { exitCode: 0, signal: null, stdout: '', stderr: '' };
    }),
  };
}

describe('AgentDeviceAdapter', () => {
  it('closes the session after a successful snapshot', async () => {
    const processRunner = runner();
    await new AgentDeviceAdapter({ executable: 'agent-device' }).run({
      job,
      artifactDir: '/tmp/job-1',
      signal: new AbortController().signal,
      processRunner,
    });

    expect(processRunner.calls.map((call) => call[0])).toEqual([
      'agent-device',
      'agent-device',
      'agent-device',
    ]);
    expect(processRunner.calls[2]).toContain('close');
  });

  it('attempts cleanup when open fails', async () => {
    const processRunner = runner([
      { exitCode: 1, signal: null, stdout: '', stderr: 'runner timeout' },
      { exitCode: 0, signal: null, stdout: '', stderr: '' },
    ]);

    await expect(new AgentDeviceAdapter().run({
      job,
      artifactDir: '/tmp/job-1',
      signal: new AbortController().signal,
      processRunner,
    })).rejects.toThrow('agent-device open failed');

    expect(processRunner.calls[1]).toContain('close');
  });
});
