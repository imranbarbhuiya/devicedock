import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { ProcessRunner } from './process.js';
import type { JobRecord, JobRequest, JobResult, JobStatus } from './types.js';
import type { TestAdapter } from './adapters/types.js';

export interface JobQueueOptions {
  artifactRoot: string;
  processRunner: ProcessRunner;
  capacities?: Record<string, number>;
  defaultTimeoutMs?: number;
}

interface ActiveJob {
  controller: AbortController;
  timer?: NodeJS.Timeout;
}

export class JobQueue {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly active = new Map<string, ActiveJob>();
  private readonly events = new EventEmitter();
  private draining = false;
  private readonly capacities: Record<string, number>;
  private readonly artifactRoot: string;
  private readonly processRunner: ProcessRunner;
  private readonly defaultTimeoutMs: number;

  constructor(private readonly adapters: readonly TestAdapter[], options: JobQueueOptions) {
    this.artifactRoot = options.artifactRoot;
    this.processRunner = options.processRunner;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 10 * 60 * 1000;
    this.capacities = { host: 4, ...options.capacities };
  }

  submit(request: JobRequest): JobRecord {
    const adapter = this.adapters.find((candidate) => candidate.name === request.adapter && candidate.supports({
      ...request,
      id: 'validation',
      resourceKey: request.resourceKey ?? this.defaultResourceKey(request),
      status: 'queued',
      submittedAt: new Date().toISOString(),
    }));
    if (!adapter) throw new Error(`No adapter '${request.adapter}' supports ${request.kind} jobs`);

    const now = new Date().toISOString();
    const job: JobRecord = {
      ...request,
      id: randomUUID(),
      resourceKey: request.resourceKey ?? this.defaultResourceKey(request),
      status: 'queued',
      submittedAt: now,
    };
    this.jobs.set(job.id, job);
    void this.drain();
    return this.clone(job);
  }

  get(jobId: string): JobRecord | undefined {
    const job = this.jobs.get(jobId);
    return job ? this.clone(job) : undefined;
  }

  list(): JobRecord[] {
    return [...this.jobs.values()].map((job) => this.clone(job));
  }

  cancel(jobId: string): JobRecord | undefined {
    const job = this.jobs.get(jobId);
    if (!job || isTerminal(job.status)) return job ? this.clone(job) : undefined;
    if (job.status === 'queued') {
      this.update(job, { status: 'cancelled', finishedAt: new Date().toISOString(), error: 'Cancelled before execution' });
    } else {
      this.active.get(jobId)?.controller.abort();
    }
    void this.drain();
    return this.clone(job);
  }

  async waitForTerminal(jobId: string, timeoutMs = this.defaultTimeoutMs): Promise<JobRecord> {
    const existing = this.jobs.get(jobId);
    if (!existing) throw new Error(`Unknown job '${jobId}'`);
    if (isTerminal(existing.status)) return this.clone(existing);

    return new Promise<JobRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.events.off(`job:${jobId}`, onChange);
        reject(new Error(`Timed out waiting for job '${jobId}'`));
      }, timeoutMs);
      const onChange = () => {
        const current = this.jobs.get(jobId);
        if (current && isTerminal(current.status)) {
          clearTimeout(timer);
          this.events.off(`job:${jobId}`, onChange);
          resolve(this.clone(current));
        }
      };
      this.events.on(`job:${jobId}`, onChange);
    });
  }

  private defaultResourceKey(request: JobRequest): string {
    if (request.kind === 'host') return 'host';
    return request.device ? `device:${request.device.platform}:${request.device.id}` : 'device:shared';
  }

  private capacityFor(resourceKey: string): number {
    if (resourceKey === 'host') return this.capacities.host ?? 4;
    return this.capacities[resourceKey] ?? 1;
  }

  private async drain(): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      let started = true;
      while (started) {
        started = false;
        const queued = [...this.jobs.values()].filter((job) => job.status === 'queued');
        for (const job of queued) {
          const running = [...this.jobs.values()].filter((candidate) => candidate.status === 'running' && candidate.resourceKey === job.resourceKey).length;
          if (running >= this.capacityFor(job.resourceKey)) continue;
          started = true;
          this.start(job);
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private start(job: JobRecord): void {
    const controller = new AbortController();
    const timeoutMs = job.timeoutMs ?? this.defaultTimeoutMs;
    const active: ActiveJob = { controller };
    active.timer = setTimeout(() => controller.abort(), timeoutMs);
    this.active.set(job.id, active);
    this.update(job, { status: 'running', startedAt: new Date().toISOString() });

    void this.execute(job, controller.signal).finally(() => {
      if (active.timer) clearTimeout(active.timer);
      this.active.delete(job.id);
      void this.drain();
    });
  }

  private async execute(job: JobRecord, signal: AbortSignal): Promise<void> {
    const artifactDir = join(this.artifactRoot, job.id);
    await mkdir(artifactDir, { recursive: true });
    const adapter = this.adapters.find((candidate) => candidate.name === job.adapter);
    if (!adapter) {
      this.update(job, { status: 'failed', finishedAt: new Date().toISOString(), error: `Adapter '${job.adapter}' disappeared` });
      return;
    }

    try {
      const result = await adapter.run({ job, artifactDir, signal, processRunner: this.processRunner });
      if (signal.aborted) {
        this.update(job, { status: 'cancelled', finishedAt: new Date().toISOString(), error: 'Cancelled while running' });
      } else {
        this.update(job, { status: 'passed', finishedAt: new Date().toISOString(), result });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.update(job, {
        status: signal.aborted ? 'cancelled' : 'failed',
        finishedAt: new Date().toISOString(),
        error: signal.aborted ? 'Cancelled while running' : message,
      });
    }
  }

  private update(job: JobRecord, patch: Partial<JobRecord>): void {
    Object.assign(job, patch);
    this.events.emit(`job:${job.id}`, job);
  }

  private clone(job: JobRecord): JobRecord {
    return structuredClone(job);
  }
}

function isTerminal(status: JobStatus): boolean {
  return status === 'passed' || status === 'failed' || status === 'cancelled';
}
