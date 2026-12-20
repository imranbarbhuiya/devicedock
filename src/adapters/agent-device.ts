import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { TestAdapter } from './types.js';
import { assertSuccessful } from './types.js';

export interface AgentDeviceAdapterOptions {
  executable?: string;
  session?: string;
  stateDir?: string;
  cwd?: string;
  closeAfterRun?: boolean;
}

export class AgentDeviceAdapter implements TestAdapter {
  readonly name = 'agent-device';

  constructor(private readonly options: AgentDeviceAdapterOptions = {}) {}

  supports(job: Parameters<TestAdapter['supports']>[0]): boolean {
    return job.kind === 'ui' || job.kind === 'semantic';
  }

  async run({ job, artifactDir, signal, processRunner }: Parameters<TestAdapter['run']>[0]) {
    if (!job.app || !job.device) throw new Error('agent-device jobs require app and device');
    if (job.app.platform !== job.device.platform) throw new Error('app and device platforms must match');

    const executable = this.options.executable ?? 'agent-device';
    const session = this.options.session ?? `mobile-test-broker-${job.device.id}`;
    const stateDir = this.options.stateDir ?? process.env.MOBILE_TEST_BROKER_AGENT_DEVICE_STATE_DIR ?? join(homedir(), '.mobile-test-broker', 'agent-device');
    const selector = job.device.platform === 'ios' ? '--udid' : '--serial';
    let runError: unknown;

    try {
      if (job.replayFile) {
        const replayFile = await materializeReplayFile(job.replayFile, artifactDir);
        const replay = await processRunner.run(
          executable,
          ['replay', replayFile, selector, job.device.id, '--session', session],
          {
            ...this.processOptions(artifactDir, signal),
            env: { AGENT_DEVICE_STATE_DIR: stateDir, AD_ARTIFACTS: artifactDir },
          },
        );
        assertSuccessful(replay, 'agent-device replay');
        return { exitCode: replay.exitCode ?? undefined, signal: replay.signal ?? undefined, artifacts: [artifactDir], summary: 'agent-device replay completed' };
      }

      const open = await processRunner.run(
        executable,
        ['open', job.app.id, '--platform', job.app.platform, selector, job.device.id, '--session', session],
        { ...this.processOptions(artifactDir, signal), env: { AGENT_DEVICE_STATE_DIR: stateDir } },
      );
      assertSuccessful(open, 'agent-device open');

      const snapshot = await processRunner.run(
        executable,
        ['snapshot', '-i', '--platform', job.app.platform, selector, job.device.id, '--session', session],
        { ...this.processOptions(artifactDir, signal), env: { AGENT_DEVICE_STATE_DIR: stateDir } },
      );
      assertSuccessful(snapshot, 'agent-device snapshot');
      return { exitCode: snapshot.exitCode ?? undefined, signal: snapshot.signal ?? undefined, artifacts: [artifactDir], summary: 'agent-device opened the app and captured a snapshot' };
    } catch (error) {
      runError = error;
      throw error;
    } finally {
      if (this.options.closeAfterRun !== false) {
        const close = await processRunner.run(
          executable,
          ['close', '--platform', job.app.platform, selector, job.device.id, '--session', session],
          { ...this.processOptions(artifactDir), env: { AGENT_DEVICE_STATE_DIR: stateDir } },
        ).catch(() => undefined);
        if (!close && !runError && !job.replayFile) throw new Error('agent-device close failed');
      }
    }
  }

  private processOptions(artifactDir: string, signal?: AbortSignal) {
    return { cwd: this.options.cwd, signal, artifactDir, killProcessGroup: true };
  }
}

async function materializeReplayFile(replayFile: string, artifactDir: string): Promise<string> {
  const source = await readFile(replayFile, 'utf8');
  const hasClose = source.split(/\r?\n/).some((line) => /^\s*close(?:\s|$)/.test(line));
  if (hasClose) return replayFile;

  await mkdir(artifactDir, { recursive: true });
  const brokerReplayFile = join(artifactDir, 'broker-replay.ad');
  await writeFile(brokerReplayFile, `${source.trimEnd()}\n\n# Broker cleanup\nclose\n`);
  return brokerReplayFile;
}
