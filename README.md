# DeviceDock

DeviceDock is a standalone local mobile-device test broker and adapter runtime. It lets agents, test runners, CI helpers, and custom automation clients share one iOS simulator or Android emulator.

The broker keeps device-mutating work exclusive while clients submit jobs asynchronously. DeviceDock owns reservations, scheduling, cancellation, artifacts, and the HTTP or MCP interface. The selected adapter owns the test runner or debugging tool.

## Integration examples

The repository includes reference adapters for common mobile workflows. These integrations are optional, and DeviceDock can load any adapter that implements the exported `TestAdapter` contract or any configured executable adapter. DeviceDock does not install a specific runner for you. Each integration can be installed and versioned by the project that uses it.

- `agent-device` for device sessions, claims, transport, screenshots, logs, and cleanup
- `@e2e-dev/mobile` for repeatable mobile flows, assertions, replay, and reports
- Argent for optional debugging, profiling, React Native inspection, and network diagnostics

## Current status

The first broker slice is working locally. It includes an in-memory job queue, per-device serialization, host-job parallelism, HTTP submission and status endpoints, and process adapters that can be extended without changing the queue.

## Run it

Requirements are Bun 1.5 or later.

```bash
bun install
bun run dev
```

The service binds to `127.0.0.1:47831` by default. Set `PORT` to change it.

Submit a fake smoke job while the service is running:

```bash
curl -X POST http://127.0.0.1:47831/jobs \
  -H 'content-type: application/json' \
  -d '{"adapter":"fake","kind":"ui","device":{"platform":"ios","id":"sim-1"}}'
```

The API currently exposes `GET /health`, `GET /jobs`, `POST /jobs`, `GET /jobs/:id`, and `POST /jobs/:id/cancel`.

## Add an integration

DeviceDock accepts adapters by name. The default service includes the reference adapters above. A configuration file can add a custom adapter without modifying DeviceDock core.

```ts
import { createCommandAdapter } from 'devicedock';

export default {
	adapters: [
		createCommandAdapter({
			name: 'my-runner',
			executable: 'my-runner',
			buildArgs: (job) => ['run', job.testFile ?? ''],
		}),
	],
};
```

Run DeviceDock with the configuration file.

```bash
bun run dev -- --config ./devicedock.config.ts
```

Configured executables and argument builders are trusted local configuration. Job requests never contain arbitrary shell commands.

## Verify the project

```bash
bun run typecheck
bun test
bun run build
```

## Automated publishing

Release publishing runs in GitHub Actions through npm trusted publishing. The workflow uses Bun for installation, formatting, linting, typechecking, tests, and builds. npm uses GitHub's short-lived OIDC identity, so no npm publish token is stored in the repository.

After updating the version in `package.json`, create and push a matching tag.

```bash
git tag v0.2.1
git push origin v0.2.1
```

## Working principles

- One worker owns a device claim at a time.
- Agents receive a job ID instead of waiting on the simulator.
- Host-only tests remain parallel.
- UI jobs serialize device state and return artifact locations.
- The broker keeps raw device control inside the worker process.

## Standalone tool mode

The broker is an independent local service. Agents and test runners do not need code changes in the
app bundle. They submit a job to the broker, and the broker invokes the selected adapter behind the
exclusive device lock.

Build and run the standalone executable:

```bash
bun run build
bun run start
```

The package exposes a `devicedock` binary after installation or linking. HTTP clients
can use the localhost API, while agent integrations can use MCP.

## MCP mode

The broker can run as a local MCP server for a coding agent:

```bash
bun run broker:mcp
```

The broker exposes the MCP tools `submit_mobile_test`, `get_mobile_test_status`, `cancel_mobile_test`, and `list_mobile_tests`. MCP submission is asynchronous. The agent can keep working and query the job later.

## Project working directory

E2E jobs can set `cwd` to the project root. This lets the broker run a project’s existing E2E config without copying the app or changing its bundle.

```json
{
	"adapter": "e2e",
	"kind": "ui",
	"cwd": "/absolute/path/to/project",
	"testFile": "journeys/profile.e2e.ts",
	"e2eTarget": "android",
	"device": { "platform": "android", "id": "emulator-5554" }
}
```

Set `e2eTarget` for projects whose config enables more than one platform. The broker passes that target to E2E so an Android job does not inspect an iOS simulator or a web target.
