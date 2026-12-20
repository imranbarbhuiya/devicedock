import type { TestAdapter } from './types.js';
import { assertSuccessful } from './types.js';

export interface AgentDeviceAdapterOptions {
  executable?: string;
  session?: string;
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
    const selector = job.device.platform === 'ios' ? '--udid' : '--serial';
    let runError: unknown;

    try {
      const open = await processRunner.run(
        executable,
        ['open', job.app.id, '--platform', job.app.platform, selector, job.device.id, '--session', session],
        this.processOptions(artifactDir, signal),
      );
      assertSuccessful(open, 'agent-device open');

      if (job.replayFile) {
        const replay = await processRunner.run(
          executable,
          ['test', job.replayFile, '--platform', job.app.platform, selector, job.device.id, '--session', session, '--artifacts-dir', artifactDir],
          this.processOptions(artifactDir, signal),
        );
        assertSuccessful(replay, 'agent-device replay');
        return { exitCode: replay.exitCode ?? undefined, signal: replay.signal ?? undefined, artifacts: [artifactDir], summary: 'agent-device replay completed' };
      }

      const snapshot = await processRunner.run(
        executable,
        ['snapshot', '-i', '--platform', job.app.platform, selector, job.device.id, '--session', session],
        this.processOptions(artifactDir, signal),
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
          this.processOptions(artifactDir),
        ).catch(() => undefined);
        if (!close && !runError) throw new Error('agent-device close failed');
      }
    }
  }

  private processOptions(artifactDir: string, signal?: AbortSignal) {
    return { cwd: this.options.cwd, signal, artifactDir };
  }
}
