import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { JobQueue } from './job-queue.js';
import { jobRequestSchema } from './types.js';

function toolResult(value: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  };
}

export function createBrokerMcpServer(queue: JobQueue): McpServer {
  const server = new McpServer({ name: 'mobile-test-broker', version: '0.1.0' });

  server.registerTool(
    'submit_mobile_test',
    {
      title: 'Submit mobile test',
      description: 'Submit a mobile test job. The call returns immediately with a job ID. UI and semantic jobs are serialized per device.',
      inputSchema: jobRequestSchema,
    },
    async (input) => toolResult(queue.submit(input)),
  );

  server.registerTool(
    'get_mobile_test_status',
    {
      title: 'Get mobile test status',
      description: 'Read the current status and result for a submitted mobile test job.',
      inputSchema: { jobId: z.string().min(1) },
    },
    async ({ jobId }) => {
      const job = queue.get(jobId);
      return job ? toolResult(job) : { content: [{ type: 'text' as const, text: `Unknown job '${jobId}'` }], isError: true };
    },
  );

  server.registerTool(
    'cancel_mobile_test',
    {
      title: 'Cancel mobile test',
      description: 'Cancel a queued or running mobile test job and release its worker when the process exits.',
      inputSchema: { jobId: z.string().min(1) },
    },
    async ({ jobId }) => {
      const job = queue.cancel(jobId);
      return job ? toolResult(job) : { content: [{ type: 'text' as const, text: `Unknown job '${jobId}'` }], isError: true };
    },
  );

  server.registerTool(
    'list_mobile_tests',
    {
      title: 'List mobile tests',
      description: 'List submitted mobile test jobs and their current statuses.',
      inputSchema: {},
    },
    async () => toolResult({ jobs: queue.list() }),
  );

  return server;
}

export async function runBrokerMcp(queue: JobQueue): Promise<void> {
  const server = createBrokerMcpServer(queue);
  await server.connect(new StdioServerTransport());
}
