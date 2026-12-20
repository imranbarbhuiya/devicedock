# Architecture

## Runtime

The broker is a localhost service. Agents submit jobs over MCP or HTTP and receive a job ID immediately. A worker owns the device claim and performs device-mutating work.

```text
agent session A ─┐
agent session B ─┼─> broker API ─> job queue ─> one device worker
agent session C ─┘                         ├─ agent-device
                                           ├─ E2E
                                           └─ Argent diagnostics
```

## Resource isolation

Each job has a `resourceKey`. UI and semantic jobs default to a device-specific key and run one at a time per device. Host jobs use the `host` key and can run concurrently. The key is the first scheduling boundary. The device worker adds an agent-device claim before any external command is allowed to mutate a device, then closes the session after the job by default. This gives agents asynchronous access to one simulator or emulator while keeping visible app state changes serialized.

The first slice deliberately time-shares a device. Two agents cannot safely drive different visible app states at the same instant because the platform has one foreground and input stream. Parallel work comes from queueing submissions, running independent host work, and using separate devices when the user chooses to add them.

## Adapter contract

Adapters receive a validated job, a per-job artifact directory, an abort signal, and a process runner. They must return structured results and leave stdout, stderr, screenshots, videos, and reports under the artifact directory.

- `agent-device` opens the selected app and can replay a saved `.ad` script.
- `e2e` runs a selected E2E test file with one worker and the worker session in its environment.
- `argent` runs a selected diagnostic tool after a failed or requested run.

The first implementation uses child-process boundaries. This keeps the broker independent from private runner internals while we validate scheduling and cleanup. A later milestone can move to the typed agent-device client where it improves lifecycle guarantees.

MCP is a local stdio entry point for coding agents. HTTP remains available for scripts and dashboards. Both surfaces submit the same queue records and share the same resource locks.

This makes the broker a separate tool rather than a feature embedded in one runner. `agent-device`, E2E, and Argent remain replaceable process adapters. A future adapter can implement `TestAdapter` without changing the queue or either client protocol.

## Security boundary

The broker binds to loopback. Job requests contain adapter data, app identifiers, device selectors, and test paths. They do not contain arbitrary shell commands. The worker owns command construction and the device session. Authentication and MCP transport are later milestones before exposing the service beyond the local user.
