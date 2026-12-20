# Mobile Test Broker

A proof of concept for letting multiple coding agents submit mobile-app test jobs through one shared iOS simulator or Android emulator.

The broker keeps device-mutating UI work exclusive while allowing agents to submit jobs asynchronously and continue coding. It is designed to reuse existing device and test tooling instead of replacing it.

## Planned adapters

- `agent-device` for device sessions, claims, transport, screenshots, logs, and cleanup
- `@e2e-dev/mobile` for repeatable mobile flows, assertions, replay, and reports
- Argent for optional debugging, profiling, React Native inspection, and network diagnostics

## Current status

The first broker slice is working locally. It includes an in-memory job queue, per-device serialization, host-job parallelism, HTTP submission and status endpoints, and process adapters for agent-device, E2E, and Argent.

## Run it

Requirements are Node 22.12 or later and pnpm.

```bash
pnpm install
pnpm dev
```

The service binds to `127.0.0.1:47831` by default. Set `PORT` to change it.

Submit a fake smoke job while the service is running:

```bash
curl -X POST http://127.0.0.1:47831/jobs \
  -H 'content-type: application/json' \
  -d '{"adapter":"fake","kind":"ui","device":{"platform":"ios","id":"sim-1"}}'
```

The API currently exposes `GET /health`, `GET /jobs`, `POST /jobs`, `GET /jobs/:id`, and `POST /jobs/:id/cancel`.

## Verify the project

```bash
pnpm typecheck
pnpm test
pnpm build
```

## Working principles

- One worker owns a device claim at a time.
- Agents receive a job ID instead of waiting on the simulator.
- Host-only tests remain parallel.
- UI jobs serialize device state and return artifact locations.
- The broker keeps raw device control inside the worker process.

## Standalone tool mode

The broker is an independent local service. Agents and test runners do not need code changes in the
app bundle. They submit a job to the broker, and the broker invokes `agent-device`, E2E, or Argent
behind the exclusive device lock.

Build and run the standalone executable:

```bash
pnpm build
node dist/src/cli.js
```

The package also exposes a `mobile-test-broker` binary after installation or linking. HTTP clients
can use the localhost API, while agent integrations can use MCP.

## MCP mode

The broker can run as a local MCP server for a coding agent:

```bash
pnpm broker:mcp
```

The MCP tools are `submit_mobile_test`, `get_mobile_test_status`, `cancel_mobile_test`, and `list_mobile_tests`. MCP submission is asynchronous. The agent can keep working and query the job later.
