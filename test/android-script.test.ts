import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type AddressInfo } from 'node:net';
import process from 'node:process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { ChildProcessRunner } from '../src/process.js';
import { DriverClient } from '../src/sessions/android/driver-client.js';
import { Screen, type RawNode, type RawWindow } from '../src/sessions/android/screen.js';
import { App } from '../src/sessions/android/script-api.js';
import { expect as expectApp } from '../src/sessions/android/script-expect.js';

import type { ScriptJob } from '../src/sessions/android/script-main.js';
import type { ScriptResult } from '../src/sessions/types.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

let lastRef = 0;

function node(bounds: RawNode['bounds'], fields: Partial<RawNode> = {}): RawNode {
	lastRef += 1;
	return { ref: lastRef, order: lastRef, bounds, visible: true, important: true, ...fields };
}

const BUTTON = { class: 'android.widget.Button', clickable: true } as const;

function screenOf(...children: RawNode[]): RawWindow[] {
	return [{ type: 1, package: 'app.example', root: node([0, 0, 800, 1_600], { important: undefined, children }) }];
}

function snapshot(...children: RawNode[]): string {
	return new Screen(screenOf(...children), 2).toString().replaceAll(/\be\d+ /g, '');
}

function boundsOf(windows: readonly RawWindow[], ref: unknown): RawNode['bounds'] | undefined {
	return windows.flatMap(({ root }) => root.children ?? []).find((child) => child.ref === ref)?.bounds;
}

type Request = Record<string, unknown> & { command: string };

/** An app that is as it was given, until `answer` changes it or gives something else. */
async function startDriver(
	windows: () => RawWindow[],
	answer: (request: Request) => unknown = () => undefined,
): Promise<number> {
	let last: RawWindow[] = [];
	const server = createServer((socket) => {
		socket.on('error', () => {});
		createInterface({ input: socket }).on('line', (line) => {
			const request = JSON.parse(line) as Request;
			const given = answer(request);
			if (request.command === 'tree') last = windows();
			const usual = { tree: last, bounds: boundsOf(last, request.ref) }[request.command] ?? true;
			const value = given === undefined ? usual : given;
			socket.write(`${JSON.stringify({ value })}\n`);
		});
	});
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', resolve);
	});
	cleanups.push(() => server.close());
	return (server.address() as AddressInfo).port;
}

async function startApp(windows: () => RawWindow[], answer?: (request: Request) => unknown): Promise<App> {
	const driver = await DriverClient.connect(await startDriver(windows, answer));
	cleanups.push(() => driver.close());
	const app = new App(driver, 2, 2, { width: 400, height: 800 });
	app.setDefaultTimeout(400);
	return app;
}

describe('Android screen', () => {
	test('names a control after the texts in it, and leaves those out', () => {
		expect(
			snapshot(
				node([0, 0, 400, 100], {
					...BUTTON,
					id: 'save',
					children: [node([0, 0, 100, 100], { text: 'Save' }), node([100, 0, 200, 100], { text: 'changes' })],
				}),
			),
		).toBe('button "Save changes" #save');
	});

	test('looks into a view that catches taps around a form', () => {
		const field = node([0, 100, 400, 200], {
			class: 'android.widget.EditText',
			clickable: true,
			editable: true,
			hint: 'Email',
		});
		const form = node([0, 0, 800, 1_600], {
			clickable: true,
			children: [node([0, 0, 400, 100], { text: 'Sign in' }), field],
		});
		expect(snapshot(form)).toBe('text "Sign in"\ntextbox "Email"');
	});

	test('tells states, values and native IDs', () => {
		expect(
			snapshot(
				node([0, 0, 100, 100], {
					class: 'android.widget.Switch',
					clickable: true,
					checkable: true,
					checked: true,
					label: 'Alerts',
				}),
				node([0, 100, 100, 200], {
					class: 'android.widget.EditText',
					editable: true,
					label: 'Name',
					text: 'Ada',
					focused: true,
				}),
				node([0, 200, 100, 300], { ...BUTTON, text: 'Send', id: 'app.example:id/send', disabled: true }),
			),
		).toBe('switch "Alerts" value="on"\ntextbox "Name" value="Ada" focused\nbutton "Send" #send disabled');
	});

	test('leaves out what accessibility hides, and says what covers an element', () => {
		const tab = node([0, 1_500, 200, 1_600], { ...BUTTON, label: 'Home', order: 1 });
		const hidden = node([0, 0, 200, 100], { text: 'behind', important: undefined, order: 2 });
		const sheet = node([0, 800, 800, 1_600], { ...BUTTON, label: 'Sheet', order: 3 });
		expect(snapshot(tab, hidden, sheet)).toBe('button "Home" covered by button "Sheet"\nbutton "Sheet"');
		const backdrop = node([0, 0, 800, 1_600], { clickable: true, label: 'Close', order: 1 });
		const title = node([0, 800, 800, 900], { text: 'In front', order: 2 });
		expect(snapshot(backdrop, title)).toBe('element "Close"\ntext "In front"');
	});
});

describe('Android script API', () => {
	test('waits for an element to come and taps its middle, in pixels', async () => {
		const gestures: unknown[] = [];
		const late = node([100, 200, 300, 400], { ...BUTTON, label: 'Go' });
		let reads = 0;
		const app = await startApp(
			() => screenOf(...((reads += 1) > 2 ? [late] : [])),
			(request) => {
				if (request.command === 'gesture') gestures.push(request.path);
			},
		);
		await app.getByRole('button', { name: 'go' }).tap();
		expect(gestures).toEqual([
			[
				[200, 300, 0],
				[200, 300, 50],
			],
		]);
	});

	test('taps the new element when the app replaces the one it found', async () => {
		let button = node([0, 0, 100, 100], { ...BUTTON, text: 'Save' });
		const taps: unknown[] = [];
		const app = await startApp(
			() => screenOf(button),
			({ command, path, ref }) => {
				if (command === 'gesture') taps.push(path);
				if (command !== 'bounds' || ref !== 1) return undefined;
				button = node([0, 200, 100, 300], { ...BUTTON, text: 'Save' });
				return null;
			},
		);
		button = { ...button, ref: 1 };
		await app.getByRole('button', { name: 'Save' }).tap();
		expect(taps).toEqual([
			[
				[50, 250, 0],
				[50, 250, 50],
			],
		]);
	});

	test('refuses to guess between two matches or to tap through a cover', async () => {
		const first = node([0, 0, 100, 100], { ...BUTTON, label: 'Save', order: 1 });
		const second = node([0, 100, 100, 200], { ...BUTTON, label: 'Save as', order: 2 });
		const cover = node([0, 0, 100, 100], { ...BUTTON, label: 'Backdrop', order: 3 });
		const app = await startApp(() => screenOf(first, second, cover));
		await expect(app.getByText('Save').tap()).rejects.toThrow('matches 2 elements');
		await expect(app.getByText('Save', { exact: true }).tap()).rejects.toThrow('covered by button "Backdrop"');
	});

	test('asserts with retries and says what it found', async () => {
		let count = 0;
		const app = await startApp(() => screenOf(node([0, 0, 100, 100], { text: `Count: ${(count += 1)}`, id: 'count' })));
		await expectApp(app.getByTestId('count')).toHaveText('Count: 3');
		await expectApp(app.getByText('Gone')).not.toBeVisible();
		await expect(expectApp(app.getByTestId('count')).toHaveText('Nothing')).rejects.toThrow(
			/to have the text Nothing.*Count: \d/s,
		);
	});

	test('runs an expression or statements, and adds the screen when a script fails', async () => {
		const port = await startDriver(() => screenOf(node([0, 0, 100, 100], { text: 'Hello' })));
		const run = async (script: string): Promise<ScriptResult> => {
			const job: ScriptJob = { port, display: 2, scale: 2, width: 400, height: 800, script, snapshot: false };
			const file = fileURLToPath(new URL('../src/sessions/android/script-main.ts', import.meta.url));
			const { stdout } = await new ChildProcessRunner().run(process.execPath, [file, JSON.stringify(job)]);
			return JSON.parse(stdout) as ScriptResult;
		};
		const [value, statements, failure] = await Promise.all([
			run('await app.getByText("Hello").count()'),
			run('console.log("a", { b: 1 }); const size = app.screen(); return size.width;'),
			run('throw new Error("no")'),
		]);
		expect(value).toEqual({ ok: true, value: 1 });
		expect(statements).toEqual({ ok: true, value: 400, console: ['a { b: 1 }'] });
		expect(failure).toMatchObject({ ok: false, error: 'no', snapshot: expect.stringContaining('text "Hello"') });
	});
});
