import { describe, expect, it, vi } from 'vitest';
import { FakeAdapter } from '../src/adapters/fake.js';
import { JobQueue } from '../src/job-queue.js';
import type { ProcessRunner } from '../src/process.js';

const processRunner: ProcessRunner = {
  run: vi.fn(),
};

function makeQueue(delayMs = 20) {
  return new JobQueue([new FakeAdapter({ delayMs })], {
    artifactRoot: '/tmp/mobile-test-broker-test-artifacts',
    processRunner,
  });
}

describe('JobQueue', () => {
  it('serializes jobs targeting the same device', async () => {
    let active = 0;
    let peak = 0;
    const queue = new JobQueue([
      new FakeAdapter({
        delayMs: 30,
        onStart: () => { active += 1; peak = Math.max(peak, active); },
        onFinish: () => { active -= 1; },
      }),
    ], { artifactRoot: '/tmp/mobile-test-broker-test-artifacts', processRunner });

    const first = queue.submit({ adapter: 'fake', kind: 'ui', device: { platform: 'ios', id: 'sim-1' } });
    const second = queue.submit({ adapter: 'fake', kind: 'ui', device: { platform: 'ios', id: 'sim-1' } });
    const results = await Promise.all([queue.waitForTerminal(first.id), queue.waitForTerminal(second.id)]);

    expect(results.every((job) => job.status === 'passed')).toBe(true);
    expect(peak).toBe(1);
  });

  it('allows independent devices to run in parallel', async () => {
    let active = 0;
    let peak = 0;
    const queue = new JobQueue([
      new FakeAdapter({
        delayMs: 30,
        onStart: () => { active += 1; peak = Math.max(peak, active); },
        onFinish: () => { active -= 1; },
      }),
    ], { artifactRoot: '/tmp/mobile-test-broker-test-artifacts', processRunner });

    const first = queue.submit({ adapter: 'fake', kind: 'ui', device: { platform: 'ios', id: 'sim-1' } });
    const second = queue.submit({ adapter: 'fake', kind: 'ui', device: { platform: 'ios', id: 'sim-2' } });
    await Promise.all([queue.waitForTerminal(first.id), queue.waitForTerminal(second.id)]);

    expect(peak).toBe(2);
  });

  it('cancels a queued job before it acquires the device', async () => {
    const queue = makeQueue(50);
    const first = queue.submit({ adapter: 'fake', kind: 'ui', device: { platform: 'ios', id: 'sim-1' } });
    const second = queue.submit({ adapter: 'fake', kind: 'ui', device: { platform: 'ios', id: 'sim-1' } });
    queue.cancel(second.id);

    const result = await queue.waitForTerminal(second.id);
    await queue.waitForTerminal(first.id);
    expect(result.status).toBe('cancelled');
  });
});
