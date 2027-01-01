# DeviceDock

DeviceDock lets many coding agents test a mobile app on one computer at the same time.

- **App sessions** give each agent its own running copy of an iOS or Android app, with its own data, sign-in and Metro server. iOS copies need no simulator. Android copies share one emulator, each on a screen of its own.
- **The job queue** shares one iOS simulator or Android emulator for tests that need all of it. Jobs take turns on it.

## App sessions

```bash
npm install --global devicedock
devicedock setup            # for iOS
devicedock setup android    # for Android
```

Start Metro in your project, then open a copy and use it. Everything works the same for both platforms.

```bash
devicedock open alice --app ./MyApp.app --metro http://127.0.0.1:8081
devicedock open bob --app ./my-app.apk --metro http://127.0.0.1:8081 --port 3000
devicedock snapshot alice
devicedock run alice 'await app.getByRole("button", { name: "Sign in" }).tap()' --snapshot
devicedock screenshot alice -o screen.png
devicedock close alice
```

The app is an Expo development build: an `.app` for the simulator, the `.ipa` of a development build for a device, or an `.apk`. Without `--metro`, any build that carries its own JavaScript or needs none works too.

- **Every copy is separate.** Each name has its own files, credentials and preferences, and keeps them for the next time. `--fresh` starts without them.
- **Every worktree can have its own Metro.** Copies on different Metro servers run different code side by side, and Fast Refresh reaches only the copies of the worktree that was edited.
- **The bundle is compiled once.** An app that loads a development bundle compiles all of it and keeps what that took in memory. DeviceDock does it once for all copies. A copy opened after an edit waits for a new compilation. `--no-compile` gives it the source instead, which starts sooner and uses more memory.
- **Nothing gets in your way.** Copies have no window and no sound, and the Android emulator doesn't show up in `adb devices`.

Scripts are JavaScript with an API modeled on Playwright's. [docs/scripts.md](docs/scripts.md) has what works on both platforms.

### iOS

You need a Mac with Apple silicon, Xcode with an iOS Simulator runtime, and Node.js 22.12 or later. `setup` downloads [SkyRoom](https://github.com/Tabonx/SimRun) at a tested commit and builds it into `~/.devicedock`. SkyRoom runs an iOS app as a Mac process with the simulator's own UIKit. It is experimental, so check on a simulator or a device before you ship. Apps are confined: they can't read your files and don't get your shell's variables. They can use the network.

App extensions other than widgets still need a simulator or a device.

### Android

You need the Android SDK with an emulator image of Android 14 or later, and a JDK. Android Studio brings all of it, and `setup android` says what is missing. DeviceDock runs an emulator of its own and leaves yours alone. It starts with the first copy and ends with the last.

- **It runs on macOS, Windows and Linux.** The emulator needs hardware acceleration: on Windows turn on Windows Hypervisor Platform, on Linux get access to `/dev/kvm`. On a machine without a graphics card, set `DEVICEDOCK_ANDROID_GPU=swiftshader`.
- **Name the ports of your backend.** At `localhost`, an app in the emulator reaches only Metro and the ports you give with `--port`. `10.0.2.2` works as in any emulator.
- **A copy has another application ID and signature**, because Android installs an app once per ID. Services that check those, such as Google Maps, Google Sign-In and push messages, may refuse it. Test them on a device or through the job queue.
- **Memory.** The emulator gets a third of your computer's, at most 12 GB. Expect 1.5 GB for Android and up to 1 GB for each copy of a large app. `DEVICEDOCK_ANDROID_MEMORY` sets another amount, in MB.
- **Screen.** `--device 360x640` opens a copy with another size, in points. The default is 412x915.

### For agents

```json
{ "mcpServers": { "devicedock": { "command": "devicedock", "args": ["--mcp"] } } }
```

The tools are `open_app_session`, `get_app_session`, `run_in_app_session`, `screenshot_app_session`, `close_app_session` and `list_app_sessions`. All agents and terminals share one broker, which starts with the first session. `devicedock stop` ends it and every copy.

## Job queue

The queue keeps device-mutating work exclusive while clients submit jobs asynchronously. DeviceDock owns reservations, scheduling, cancellation, artifacts, and the HTTP or MCP interface. The selected adapter owns the test runner or debugging tool.

## Integration examples

The repository includes reference adapters for common mobile workflows. These integrations are optional, and DeviceDock can load any adapter that implements the exported `TestAdapter` contract or any configured executable adapter. DeviceDock does not install a specific runner for you. Each integration can be installed and versioned by the project that uses it.

- `agent-device` for device sessions, claims, transport, screenshots, logs, and cleanup
- `@e2e-dev/mobile` for repeatable mobile flows, assertions, replay, and reports
- Argent for optional debugging, profiling, React Native inspection, and network diagnostics

## Run it

Requirements are Bun 1.5 or later.

```bash
bun install
bun run dev
```

The service binds to `127.0.0.1:47831` by default. Set `DEVICEDOCK_PORT` to change it.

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
git tag v0.5.0
git push origin v0.5.0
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
