# DeviceDock

DeviceDock lets many coding agents test a mobile app on one computer at the same time. Nobody waits for the simulator, and you don't need one per agent.

- **App sessions** give each agent its own running copy of an iOS or Android app, with its own data, sign-in and Metro server. iOS copies need no simulator. Android copies share one emulator, each on a screen of its own.
- **The job queue** shares one iOS simulator or Android emulator for tests that need all of it. Jobs take turns on it.

| App sessions | macOS              | Windows | Linux |
| ------------ | ------------------ | ------- | ----- |
| Android      | yes                | yes     | yes   |
| iOS          | with Apple silicon | no      | no    |

You need Node.js 22.12 or later.

## App sessions

```bash
npm install --global devicedock
devicedock setup            # for iOS, on a Mac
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

If a Windows shell changes the quotes in a script, save it to a file and pass that on: `type tap.js | devicedock run alice -`.

### iOS

You need a Mac with Apple silicon and Xcode with an iOS Simulator runtime. `setup` downloads [SkyRoom](https://github.com/Tabonx/SimRun) at a tested commit and builds it into `~/.devicedock`. SkyRoom runs an iOS app as a Mac process with the simulator's own UIKit. It is experimental, so check on a simulator or a device before you ship. Apps are confined: they can't read your files and don't get your shell's variables. They can use the network.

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

Some tests need a whole device: system dialogs, push messages, or a test runner you already have. Submit them as jobs. You get a job ID at once, one job at a time has the device, and the result comes with its logs and screenshots.

`devicedock` starts the broker at `127.0.0.1:47831`. `DEVICEDOCK_PORT` sets another port. This sends it a job that needs no device:

```bash
curl -X POST http://127.0.0.1:47831/jobs \
  -H 'content-type: application/json' \
  -d '{"adapter":"fake","kind":"ui","device":{"platform":"ios","id":"sim-1"}}'
```

The API has `GET /health`, `GET /jobs`, `POST /jobs`, `GET /jobs/:id` and `POST /jobs/:id/cancel`. Agents can use the MCP tools `submit_mobile_test`, `get_mobile_test_status`, `cancel_mobile_test` and `list_mobile_tests` from the same MCP server as above.

### Adapters

An adapter runs the job with a tool that your project installs. DeviceDock brings three, and none is required:

- `agent-device` for device sessions, screenshots and logs
- `@e2e-dev/mobile` for repeatable flows, assertions and reports
- Argent for debugging, profiling and network inspection

Add your own in a configuration file, and start the broker with `devicedock --config ./devicedock.config.ts`:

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

The configuration is trusted. Jobs can't contain shell commands.

### Running a project's E2E tests

`cwd` is the project's folder, so its own E2E configuration applies. If that has more than one platform, `e2eTarget` picks one.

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

## Development

You need Bun 1.5 or later. [docs/architecture.md](docs/architecture.md) explains how it works.

```bash
bun install
bun run dev
bun run typecheck
bun test
bun run build
bun test/e2e/android.ts    # two copies in a real emulator
```

To release, set the version in `package.json` and `src/mcp.ts`, then push a matching tag such as `v0.5.0`. GitHub Actions checks the package and publishes it through npm trusted publishing.
