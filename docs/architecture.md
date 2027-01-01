# Architecture

## Runtime

The broker is a localhost service. Agents submit jobs over MCP or HTTP and receive a job ID immediately. A worker owns the device claim and performs device-mutating work.

```text
agent session A ─┐
agent session B ─┼─> broker API ─> job queue ─> one device worker
agent session C ─┘                         └─ selected adapter process
```

## Resource isolation

Each job has a `resourceKey`. UI and semantic jobs default to a device-specific key and run one at a time per device. Host jobs use the `host` key and can run concurrently. The key is the first scheduling boundary. The device worker adds the adapter's device claim before any external command is allowed to mutate a device, then runs the adapter cleanup policy. This gives clients asynchronous access to one simulator or emulator while keeping visible app state changes serialized.

The queue time-shares a device, because a simulator or emulator has one foreground app and one input stream. Work that only needs the app runs in parallel in app sessions instead.

## App sessions

```text
agent A ── MCP ─┐                 ┌─ app copy A ── front A ─┐
agent B ── MCP ─┼─> one broker ───┼─ app copy B ── front B ─┼─> Metro of worktree 1
terminal ─ CLI ─┘   (HTTP)        └─ app copy C ── front C ───> Metro of worktree 2
```

- `SessionManager` keeps the copies. Opening one returns at once, and clients ask until it is ready, because the first bundle of a large app takes minutes.
- `AppHost` runs the apps. `SkyRoomHost` is the only one so far. It starts a SkyRoom server of its own, with its own socket and data, and ends it with the last copy, because its memory grows with every launch.
- `MetroFront` is a small proxy, one for each copy. It puts its own address into the manifest, so the app sends everything through it, and hands out the compiled bundle. It knows that the app runs when that connects to `/hot` for Fast Refresh.
- `BundleCompiler` runs the Hermes compiler of the project's own React Native, because bytecode of another version doesn't load. Each request asks Metro for the source first and looks its hash up, so a copy never gets an outdated bundle.

A session fails with a reason and releases what it started. After a crash of the broker, the next session ends the copies that were left.

## Adapter contract

Adapters receive a validated job, a per-job artifact directory, an abort signal, and a process runner. They must return structured results and leave stdout, stderr, screenshots, videos, and reports under the artifact directory.

- Reference adapters can open the selected app, run an E2E file, or invoke diagnostics.
- Configured command adapters can invoke any trusted local runner with job context and artifact capture.

The first implementation uses child-process boundaries. This keeps the broker independent from private runner internals while we validate scheduling and cleanup. A later milestone can move to the typed agent-device client where it improves lifecycle guarantees.

MCP is a local stdio entry point for coding agents. HTTP remains available for scripts and dashboards. Both surfaces submit the same queue records and share the same resource locks.

This makes the broker a separate tool rather than a feature embedded in one runner. The reference integrations remain replaceable process adapters. Any future adapter can implement `TestAdapter` without changing the queue or either client protocol.

## Security boundary

The broker binds to loopback. Job requests contain adapter data, app identifiers, device selectors, and test paths. They do not contain arbitrary shell commands. Requests from web pages are refused: browsers send an `Origin`, and a rebound domain shows in `Host`. Apps in sessions are confined by SkyRoom's sandbox, and requests can't turn that off. The worker owns command construction and the device session. Authentication and MCP transport are later milestones before exposing the service beyond the local user.
