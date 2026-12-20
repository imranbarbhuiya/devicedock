import { clearTimeout, setTimeout } from 'node:timers';

import type { TestAdapter } from './types.js';

export interface FakeAdapterOptions {
	delayMs?: number;
	onStart?: (jobId: string) => void;
	onFinish?: (jobId: string) => void;
}

export class FakeAdapter implements TestAdapter {
	readonly name = 'fake';

	constructor(private readonly options: FakeAdapterOptions = {}) {}

	supports(): boolean {
		return true;
	}

	async run({ job, signal }: Parameters<TestAdapter['run']>[0]) {
		this.options.onStart?.(job.id);
		const delayMs = this.options.delayMs ?? 10;
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, delayMs);
			const abort = () => {
				clearTimeout(timer);
				reject(new Error('Job cancelled'));
			};
			if (signal.aborted) abort();
			else signal.addEventListener('abort', abort, { once: true });
		});
		this.options.onFinish?.(job.id);
		return { artifacts: [], summary: 'fake adapter completed' };
	}
}
