import { z } from 'zod';

export const platformSchema = z.enum(['ios', 'android']);
export const jobKindSchema = z.enum(['host', 'semantic', 'ui', 'diagnostic']);
export const adapterNameSchema = z.string().min(1);

export type Platform = z.infer<typeof platformSchema>;
export type JobKind = z.infer<typeof jobKindSchema>;
export type AdapterName = z.infer<typeof adapterNameSchema>;
export type JobStatus = 'queued' | 'running' | 'passed' | 'failed' | 'cancelled';

export const jobRequestSchema = z.object({
	adapter: adapterNameSchema,
	kind: jobKindSchema,
	app: z
		.object({
			platform: platformSchema,
			id: z.string().min(1),
			artifact: z.string().min(1).optional(),
		})
		.optional(),
	device: z
		.object({
			platform: platformSchema,
			id: z.string().min(1),
		})
		.optional(),
	testFile: z.string().min(1).optional(),
	e2eTarget: z.enum(['web', 'ios', 'android']).optional(),
	replayFile: z.string().min(1).optional(),
	diagnosticTool: z.string().min(1).optional(),
	diagnosticArgs: z.array(z.string()).optional(),
	resourceKey: z.string().min(1).optional(),
	cwd: z.string().min(1).optional(),
	timeoutMs: z
		.number()
		.int()
		.positive()
		.max(60 * 60 * 1_000)
		.optional(),
	metadata: z.record(z.string(), z.string()).optional(),
	parameters: z.record(z.string(), z.unknown()).optional(),
});

export type JobRequest = z.infer<typeof jobRequestSchema>;

export interface JobResult {
	exitCode?: number;
	signal?: string;
	summary?: string;
	artifacts: string[];
	metadata?: Record<string, string>;
}

export interface JobRecord extends JobRequest {
	id: string;
	resourceKey: string;
	status: JobStatus;
	submittedAt: string;
	startedAt?: string;
	finishedAt?: string;
	result?: JobResult;
	error?: string;
}
