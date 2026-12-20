import type { TestAdapter } from './types.js';
import { assertSuccessful } from './types.js';

export interface ArgentAdapterOptions {
  executable?: string;
  cwd?: string;
  session?: string;
}

export class ArgentAdapter implements TestAdapter {
  readonly name = 'argent';

  constructor(private readonly options: ArgentAdapterOptions = {}) {}

  supports(job: Parameters<TestAdapter['supports']>[0]): boolean {
    return job.kind === 'diagnostic';
  }

  async run({ job, artifactDir, signal, processRunner }: Parameters<TestAdapter['run']>[0]) {
    if (!job.diagnosticTool) throw new Error('Argent jobs require diagnosticTool');
    const session = this.options.session ?? `mobile-test-broker-${job.device?.id ?? 'default'}`;
    const result = await processRunner.run(
      this.options.executable ?? 'argent',
      ['run', job.diagnosticTool, ...(job.diagnosticArgs ?? [])],
      {
        cwd: this.options.cwd,
        signal,
        artifactDir,
        env: { ARGENT_SESSION: session },
        killProcessGroup: true,
      },
    );
    assertSuccessful(result, 'argent diagnostic');
    return { exitCode: result.exitCode ?? undefined, signal: result.signal ?? undefined, artifacts: [artifactDir], summary: 'Argent diagnostic completed' };
  }
}
