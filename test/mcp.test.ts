import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { FakeAdapter } from '../src/adapters/fake.js';
import { createBrokerMcpServer } from '../src/mcp.js';
import { JobQueue } from '../src/job-queue.js';
import type { ProcessRunner } from '../src/process.js';

const processRunner: ProcessRunner = { run: vi.fn() };

function textFromToolResult(result: unknown): string {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  const text = content.find((item) => item.type === 'text')?.text;
  if (!text) throw new Error('MCP tool result did not include text content');
  return text;
}

describe('broker MCP server', () => {
  it('exposes asynchronous submit and status tools', async () => {
    const queue = new JobQueue([new FakeAdapter({ delayMs: 5 })], {
      artifactRoot: '/tmp/mobile-test-broker-mcp-artifacts',
      processRunner,
    });
    const server = createBrokerMcpServer(queue);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'broker-mcp-test', version: '0.1.0' });

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual([
      'submit_mobile_test',
      'get_mobile_test_status',
      'cancel_mobile_test',
      'list_mobile_tests',
    ]);

    const submitted = await client.callTool({
      name: 'submit_mobile_test',
      arguments: {
        adapter: 'fake',
        kind: 'ui',
        device: { platform: 'ios', id: 'sim-1' },
      },
    });
    const submittedJob = JSON.parse(textFromToolResult(submitted)) as { id: string; status: string };
    expect(submittedJob.id).toEqual(expect.any(String));
    expect(['queued', 'running', 'passed']).toContain(submittedJob.status);

    await queue.waitForTerminal(submittedJob.id);
    const status = await client.callTool({ name: 'get_mobile_test_status', arguments: { jobId: submittedJob.id } });
    const statusJob = JSON.parse(textFromToolResult(status)) as { id: string; status: string };
    expect(statusJob).toMatchObject({ id: submittedJob.id, status: 'passed' });

    await client.close();
    await server.close();
  });
});
