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
- `AppHost` runs the apps of one platform. It starts with the first copy and ends with the last, because it takes memory of its own.
- `SkyRoomHost` runs iOS apps in a SkyRoom server of its own, with its own socket and data.
- `AndroidHost` runs Android apps in one emulator of its own. See below.
- `MetroFront` is a small proxy, one for each copy. It puts its own address into the manifest, so the app sends everything through it, and hands out the compiled bundle. It knows that the app runs when that connects to `/hot` for Fast Refresh.
- `BundleCompiler` runs the Hermes compiler of the project's own React Native, because bytecode of another version doesn't load. Each request asks Metro for the source first and looks its hash up, so a copy never gets an outdated bundle.

### Android copies

An emulator usually shows one app to one user. Three things make it serve several:

- **Another application ID for each copy.** `ApkCopies` rewrites the ID in the compiled manifest and the resource table, and every name in the manifest that Android wants to be unique. It signs the result with a key of its own. The code stays as it is, so a copy takes seconds and needs no build.
- **A display for each copy.** `Driver.java` runs in the emulator as the shell user and creates virtual displays that are trusted and have an input focus of their own. Without the second, a tap in one app takes the keyboard away from the others. Each display draws into memory, which is where screenshots come from.
- **One driver for all.** Android allows one `UiAutomation` at a time, so the same process reads the screens and sends the touches for every copy. Text is set through accessibility, because Android drops some of the letters that are injected as keys.

The emulator registers with an adb server of its own on another port. In the usual one, a second device would break every `adb` command that names none. Its main display has the scale of the copies' displays, because React Native measures text with it.

Scripts run in a process of their own on the computer, one per call. Node's permission model keeps them from files and other programs.

A session fails with a reason and releases what it started. After a crash of the broker, the next session ends the copies that were left.

## Adapter contract

Adapters receive a validated job, a per-job artifact directory, an abort signal, and a process runner. They must return structured results and leave stdout, stderr, screenshots, videos, and reports under the artifact directory.

- Reference adapters can open the selected app, run an E2E file, or invoke diagnostics.
- Configured command adapters can invoke any trusted local runner with job context and artifact capture.

The first implementation uses child-process boundaries. This keeps the broker independent from private runner internals while we validate scheduling and cleanup. A later milestone can move to the typed agent-device client where it improves lifecycle guarantees.

MCP is a local stdio entry point for coding agents. HTTP remains available for scripts and dashboards. Both surfaces submit the same queue records and share the same resource locks.

This makes the broker a separate tool rather than a feature embedded in one runner. The reference integrations remain replaceable process adapters. Any future adapter can implement `TestAdapter` without changing the queue or either client protocol.

## Security boundary

The broker binds to loopback. Job requests contain adapter data, app identifiers, device selectors, and test paths. They do not contain arbitrary shell commands. Requests from web pages are refused: browsers send an `Origin`, and a rebound domain shows in `Host`. iOS apps in sessions are confined by SkyRoom's sandbox and Android apps by the emulator, and requests can't turn that off. Scripts for Android run without access to files or programs. The worker owns command construction and the device session. Authentication and MCP transport are later milestones before exposing the service beyond the local user.
