# Mobile Test Broker

A proof of concept for letting multiple coding agents submit mobile-app test jobs through one shared iOS simulator or Android emulator.

The broker keeps device-mutating UI work exclusive while allowing agents to submit jobs asynchronously and continue coding. It is designed to reuse existing device and test tooling instead of replacing it.

## Planned adapters

- `agent-device` for device sessions, claims, transport, screenshots, logs, and cleanup
- `@e2e-dev/mobile` for repeatable mobile flows, assertions, replay, and reports
- Argent for optional debugging, profiling, React Native inspection, and network diagnostics

## Current status

Project scaffold created. The first milestone will prove one shared device worker, asynchronous job submission, deterministic cleanup, and E2E execution.

## Working principles

- One worker owns a device claim at a time.
- Agents receive a job ID instead of waiting on the simulator.
- Host-only tests remain parallel.
- UI jobs reset app state and return artifacts.
- The broker exposes semantic test operations and keeps raw device control inside the worker.
