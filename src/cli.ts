import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';

import { AgentDeviceAdapter, ArgentAdapter, E2EAdapter, FakeAdapter } from './adapters/index.js';
import { JobQueue } from './job-queue.js';
import { runBrokerMcp } from './mcp.js';
import { ChildProcessRunner } from './process.js';
import { createBrokerServer, ensureArtifactRoot } from './server.js';

const port = Number(process.env.PORT ?? 47_831);
const artifactRoot = process.env.DEVICEDOCK_ARTIFACT_ROOT ?? join(homedir(), '.devicedock', 'artifacts');
await ensureArtifactRoot(artifactRoot);

const queue = new JobQueue([new AgentDeviceAdapter(), new E2EAdapter(), new ArgentAdapter(), new FakeAdapter()], {
	artifactRoot,
	processRunner: new ChildProcessRunner(),
});
if (process.argv.includes('--mcp')) {
	await runBrokerMcp(queue);
} else {
	const server = createBrokerServer(queue);
	server.listen(port, '127.0.0.1', () => {
		console.log(`devicedock listening on http://127.0.0.1:${port}`);
		console.log(`artifacts stored in ${artifactRoot}`);
	});
}
