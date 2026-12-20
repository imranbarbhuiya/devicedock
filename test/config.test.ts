import { describe, expect, it } from 'bun:test';

import { combineAdapters } from '../src/config.js';
import { jobRequestSchema } from '../src/types.js';

describe('generic adapter registration', () => {
	it('accepts adapter names outside the reference integrations', () => {
		const request = jobRequestSchema.parse({
			adapter: 'my-runner',
			kind: 'ui',
			parameters: { suite: 'smoke' },
		});

		expect(request.adapter).toBe('my-runner');
		expect(request.parameters).toEqual({ suite: 'smoke' });
	});

	it('rejects duplicate registered adapter names', () => {
		const adapter = { name: 'my-runner', supports: () => true, run: async () => ({ artifacts: [] }) };

		expect(() => combineAdapters([adapter], [adapter])).toThrow("Duplicate adapter name 'my-runner'");
	});
});
