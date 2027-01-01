# Proof-of-concept scope

## Goal

Allow several coding agents to request mobile-app verification against one local simulator or emulator without giving every agent direct device control.

## First milestone

1. Start one device worker with a registered device-session adapter.
2. Submit jobs through a local API.
3. Execute one UI job at a time on the claimed device.
4. Return status, logs, screenshots, and test results by job ID.
5. Release the claim and close the session after success or failure. State reset hooks are a follow-up milestone.

## Job kinds

- `host` runs without a device and is eligible for parallel execution.
- `semantic` uses an app test adapter where available.
- `ui` requires the exclusive device worker.
- `diagnostic` invokes a registered diagnostic adapter after a failed or explicitly requested run.

## Out of scope for the first milestone

- Simultaneous touch injection into one ordinary iOS simulator. App sessions run copies side by side without one.
- A second device-management implementation.
- Production app instrumentation.
- Automatic cloud-device spending.
