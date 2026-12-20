import type { TestAdapter } from './types.js';
import { assertSuccessful } from './types.js';

export interface E2EAdapterOptions {
  executable?: string;
  cwd?: string;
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
    const session = this.options.session ?? `mobile-test-broker-${job.device?.id ?? 'default'}`;
    const result = await processRunner.run(
      this.options.executable ?? 'e2e',
      ['run', job.testFile, '--workers', '1'],
      {
        cwd: this.options.cwd,
        signal,
        artifactDir,
        env: {
          AGENT_DEVICE_SESSION: session,
          MOBILE_TEST_BROKER_DEVICE: job.device?.id,
          MOBILE_TEST_BROKER_PLATFORM: job.device?.platform,
          MOBILE_TEST_BROKER_APP: job.app?.id,
          MOBILE_TEST_BROKER_ARTIFACT_DIR: artifactDir,
        },
      },
    );
    assertSuccessful(result, 'e2e run');
    return { exitCode: result.exitCode ?? undefined, signal: result.signal ?? undefined, artifacts: [artifactDir], summary: 'e2e run completed' };
  }
}
