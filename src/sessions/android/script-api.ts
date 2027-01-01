import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

import { parseKey } from './keys.js';
import { describe, Screen, tidy } from './screen.js';

import type { DriverClient } from './driver-client.js';
import type { Frame, UiElement } from './screen.js';

type Text = RegExp | string;
type Direction = 'down' | 'left' | 'right' | 'up';
type State = 'attached' | 'detached' | 'hidden' | 'visible';

interface TextOptions {
	exact?: boolean;
}

interface Waiting {
	timeout?: number;
}

interface Query {
	description: string;
	find: (screen: Screen) => UiElement[];
}

interface Point {
	x: number;
	y: number;
}

const SHOW_ON_SCREEN = 16_908_342;
const POLL_MS = 60;
const TAP_MS = 50;

export class Locator {
	constructor(
		private readonly app: App,
		private readonly query: Query,
	) {}

	toString(): string {
		return `app.${this.query.description}`;
	}

	find(screen: Screen): UiElement[] {
		return this.query.find(screen);
	}

	nth(index: number): Locator {
		return this.narrow(`nth(${index})`, (found) => found.slice(index, index === -1 ? undefined : index + 1));
	}

	first(): Locator {
		return this.narrow('first()', (found) => found.slice(0, 1));
	}

	last(): Locator {
		return this.narrow('last()', (found) => found.slice(-1));
	}

	filter(options: { hasText?: Text; hasNotText?: Text; visible?: boolean }): Locator {
		const { hasText, hasNotText, visible } = options;
		const has = ({ name, value = '' }: UiElement, text: Text) => matches(name, text) || matches(value, text);
		return this.narrow(`filter(${show(options)})`, (found) =>
			found.filter(
				(element) =>
					(hasText === undefined || has(element, hasText)) &&
					(hasNotText === undefined || !has(element, hasNotText)) &&
					(visible === undefined || element.visible === visible),
			),
		);
	}

	async tap(options: Waiting = {}): Promise<void> {
		await this.app.touch([await this.touchPoint(options)], TAP_MS);
	}

	async longPress({ duration = 800, ...options }: Waiting & { duration?: number } = {}): Promise<void> {
		await this.app.touch([await this.touchPoint(options)], duration);
	}

	async swipe(
		direction: Direction,
		{ duration = 300, ...options }: Waiting & { duration?: number } = {},
	): Promise<void> {
		const { frame } = await this.ready(options);
		const middle = { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
		const isSideways = direction === 'left' || direction === 'right';
		const reach = (isSideways ? frame.width : frame.height) * (direction === 'left' || direction === 'up' ? -0.4 : 0.4);
		const end = (part: number) =>
			isSideways ? { x: middle.x + reach * part, y: middle.y } : { x: middle.x, y: middle.y + reach * part };
		await this.app.touch([end(-1), end(1)], duration);
	}

	/** Lifts the element with a long press and moves it onto the other one. */
	async dragTo(
		target: Locator,
		{ hold = 600, duration = 500, ...options }: Waiting & { hold?: number; duration?: number } = {},
	): Promise<void> {
		const from = await this.touchPoint(options);
		await this.app.touch([from, await target.touchPoint(options)], duration, hold);
	}

	async fill(text: string, options: Waiting = {}): Promise<void> {
		await this.focus(options);
		const field = await this.ready(options);
		// A field that formats its text may take a replacement for a deletion, so the old text goes first.
		if (field.value && text) await this.app.setText(field, '');
		await this.app.setText(field, text);
	}

	async type(text: string, options: Waiting = {}): Promise<void> {
		await this.focus(options);
		await this.app.type(text);
	}

	async press(keys: string, options: Waiting = {}): Promise<void> {
		if ((await this.single(options)).node.editable) await this.focus(options);
		await this.app.press(keys);
	}

	async clear(options: Waiting = {}): Promise<void> {
		await this.fill('', options);
	}

	async setChecked(isChecked: boolean, options: Waiting = {}): Promise<void> {
		if (isOn(await this.ready(options)) === isChecked) return;
		await this.tap(options);
		await this.until(options, `become ${isChecked ? 'checked' : 'unchecked'}`, ([element]) =>
			element !== undefined && isOn(element) === isChecked ? element : undefined,
		);
	}

	async check(options: Waiting = {}): Promise<void> {
		await this.setChecked(true, options);
	}

	async uncheck(options: Waiting = {}): Promise<void> {
		await this.setChecked(false, options);
	}

	async scrollIntoView(options: Waiting = {}): Promise<void> {
		const element = await this.single(options);
		if (!element.visible) await this.reveal(element, options);
	}

	async waitFor({ state = 'visible', ...options }: Waiting & { state?: State } = {}): Promise<void> {
		await this.until(options, `be ${state}`, (found) => {
			const isThere =
				state === 'visible' || state === 'hidden' ? found.some(({ visible }) => visible) : found.length > 0;
			return isThere === (state === 'visible' || state === 'attached') ? true : undefined;
		});
	}

	async count(): Promise<number> {
		return (await this.now()).length;
	}

	async all(): Promise<Locator[]> {
		return (await this.now()).map((_, index) => this.nth(index));
	}

	async isVisible(): Promise<boolean> {
		return this.find(await this.app.read()).some(({ visible }) => visible);
	}

	async isEnabled(): Promise<boolean> {
		return (await this.now()).some(({ disabled }) => !disabled);
	}

	async info(options: Waiting = {}): Promise<Omit<UiElement, 'depth' | 'listed' | 'node'>> {
		const { depth: _depth, listed: _listed, node: _node, ...record } = await this.single(options);
		return record;
	}

	async text(options: Waiting = {}): Promise<string> {
		return (await this.single(options)).name;
	}

	async value(options: Waiting = {}): Promise<string> {
		return (await this.single(options)).value ?? '';
	}

	/**
	 * Tries again until the test gives something, and says what was there if it never does. Elements that are off screen
	 * count only when none on screen matches.
	 */
	async until<Result>(
		{ timeout = this.app.defaultTimeout }: Waiting,
		goal: string,
		test: (found: UiElement[], screen: Screen) => Promise<Result | undefined> | Result | undefined,
	): Promise<Result> {
		const deadline = Date.now() + timeout;
		for (;;) {
			let screen = await this.app.read();
			let found = this.find(screen);
			if (found.length === 0) {
				screen = await this.app.read(true);
				found = this.find(screen);
			}
			const result = await test(found, screen);
			if (result !== undefined) return result;
			if (Date.now() >= deadline) {
				const seen =
					found.length === 0 ? 'nothing matches' : found.map((element) => describe(element, true)).join('\n  ');
				throw new Error(`Expected ${this} to ${goal} within ${timeout} ms, but found:\n  ${seen}`);
			}
			await delay(POLL_MS);
		}
	}

	only(found: readonly UiElement[]): UiElement | undefined {
		if (found.length > 1) {
			const list = found.map((element) => describe(element, true)).join('\n  ');
			throw new Error(`${this} matches ${found.length} elements. Narrow it down or add .first():\n  ${list}`);
		}
		return found[0];
	}

	private async now(): Promise<UiElement[]> {
		return this.find(await this.app.read(true));
	}

	private narrow(step: string, pick: (found: UiElement[]) => UiElement[]): Locator {
		return new Locator(this.app, {
			description: `${this.query.description}.${step}`,
			find: (screen) => pick(this.find(screen)),
		});
	}

	private async single(options: Waiting): Promise<UiElement> {
		return this.until(options, 'exist', (found) => this.only(found));
	}

	/** Waits until the element is alone, on screen, enabled and standing still. */
	private async ready(options: Waiting): Promise<UiElement> {
		return this.until(options, 'be ready for input', async (found) => this.settled(found));
	}

	private async settled(found: readonly UiElement[]): Promise<UiElement | undefined> {
		const element = this.only(found);
		if (!element) return undefined;
		if (!element.visible) {
			await this.app.reveal(element);
			return undefined;
		}
		return !element.disabled && (await this.app.isStill(element)) ? element : undefined;
	}

	private async reveal(element: UiElement, options: Waiting): Promise<void> {
		await this.app.reveal(element);
		if (!(await this.isVisible())) await this.app.scrollTo(this, options);
	}

	private async touchPoint(options: Waiting): Promise<Point> {
		return this.until(options, 'be ready for a touch', async (found, screen) => {
			const element = await this.settled(found);
			if (!element) return undefined;
			const { x, y, width, height } = element.frame;
			return [0.5, 0.25, 0.75]
				.map((part) => ({ x: x + width * part, y: y + height / 2 }))
				.find((point) => screen.cover(element, point.x, point.y) === undefined);
		});
	}

	private async focus(options: Waiting): Promise<void> {
		const element = await this.ready(options);
		if (!element.node.editable) throw new Error(`${describe(element)} is not a text field`);
		if (!element.focused) await this.tap(options);
	}
}

export class App {
	private defaultTimeoutMs = 5_000;

	constructor(
		private readonly driver: DriverClient,
		private readonly display: number,
		private readonly scale: number,
		private readonly size: { width: number; height: number },
	) {}

	getByRole(
		role: string,
		options: TextOptions & { name?: Text; selected?: boolean; disabled?: boolean } = {},
	): Locator {
		const { name, selected, disabled } = options;
		return this.listed(
			`getByRole(${[role, ...(Object.keys(options).length > 0 ? [options] : [])].map(show).join(', ')})`,
			(element) =>
				element.role === role &&
				(name === undefined || matches(element.name, name, options.exact)) &&
				(selected === undefined || element.selected === selected) &&
				(disabled === undefined || element.disabled === disabled),
		);
	}

	getByText(text: Text, { exact }: TextOptions = {}): Locator {
		return this.listed(`getByText(${show(text)})`, ({ name }) => matches(name, text, exact));
	}

	getByLabel(text: Text, { exact }: TextOptions = {}): Locator {
		return this.listed(
			`getByLabel(${show(text)})`,
			({ role, name }) => role !== 'text' && role !== 'heading' && matches(name, text, exact),
		);
	}

	getByPlaceholder(text: Text, { exact }: TextOptions = {}): Locator {
		return this.listed(
			`getByPlaceholder(${show(text)})`,
			({ placeholder }) => placeholder !== undefined && matches(placeholder, text, exact),
		);
	}

	getByTestId(id: Text): Locator {
		return this.locator({
			description: `getByTestId(${show(id)})`,
			find: (screen) => screen.elements.filter((element) => element.id !== undefined && matches(element.id, id, true)),
		});
	}

	ref(ref: string): Locator {
		return this.locator({
			description: `ref(${show(ref)})`,
			find: (screen) => screen.elements.filter((element) => element.ref === ref),
		});
	}

	async snapshot(options: { all?: boolean } = {}): Promise<string> {
		return (await this.read(options.all)).toString(options);
	}

	async tap(x: number, y: number): Promise<void> {
		await this.touch([{ x, y }], TAP_MS);
	}

	async longPress(x: number, y: number, { duration = 800 }: { duration?: number } = {}): Promise<void> {
		await this.touch([{ x, y }], duration);
	}

	async swipe(
		x0: number,
		y0: number,
		x1: number,
		y1: number,
		{ duration = 300 }: { duration?: number } = {},
	): Promise<void> {
		await this.touch(
			[
				{ x: x0, y: y0 },
				{ x: x1, y: y1 },
			],
			duration,
		);
	}

	/** Types at the end of the field that has focus. */
	async type(text: string): Promise<void> {
		await this.driver.send('type', { display: this.display, text });
		await this.settle();
	}

	async press(keys: string): Promise<void> {
		await this.driver.send('key', { display: this.display, ...parseKey(keys) });
		await this.settle();
	}

	async goBack(): Promise<void> {
		await this.press('Back');
	}

	/** Scrolls the largest list on screen until the element is there. */
	async scrollTo(target: Locator, { timeout = 30_000 }: Waiting = {}): Promise<void> {
		const deadline = Date.now() + timeout;
		for (const direction of ['up', 'down'] as const) {
			let before = '';
			while (Date.now() < deadline) {
				const screen = await this.read();
				const [element] = target.find(screen);
				if (element?.visible) return;
				const now = screen.toString();
				if (now === before) break;
				before = now;
				const scroller = screen.largestScroller();
				if (!scroller) throw new Error('Nothing on screen scrolls');
				await this.drag(screen.frame(scroller), direction);
			}
		}
		throw new Error(`Scrolled to both ends without finding ${target}`);
	}

	async waitForIdle({ quiet = 150, timeout = 2_000 }: Waiting & { quiet?: number } = {}): Promise<boolean> {
		return this.driver.send('idle', { display: this.display, quiet, timeout });
	}

	async waitForTimeout(ms: number): Promise<void> {
		await delay(ms);
	}

	screen(): { width: number; height: number; scale: number } {
		return { ...this.size, scale: this.scale };
	}

	setDefaultTimeout(ms: number): void {
		this.defaultTimeoutMs = ms;
	}

	get defaultTimeout(): number {
		return this.defaultTimeoutMs;
	}

	/** What is off screen takes long to read, and is seldom needed. */
	async read(all = false): Promise<Screen> {
		return new Screen(await this.driver.send('tree', { display: this.display, all }), this.scale);
	}

	async isStill({ node }: UiElement): Promise<boolean> {
		const bounds = await this.driver.send('bounds', { display: this.display, ref: node.ref });
		return isDeepStrictEqual(bounds, node.bounds);
	}

	/** A finger that goes through the points, or stays on the only one. */
	async touch(points: readonly Point[], durationMs: number, holdMs = 0): Promise<void> {
		const pixel = ({ x, y }: Point) => [x * this.scale, y * this.scale] as const;
		const [first, ...rest] = points;
		if (!first) return;
		const path: [number, number, number][] = [[...pixel(first), 0]];
		if (holdMs > 0) path.push([...pixel(first), holdMs]);
		for (const [index, point] of rest.entries()) {
			path.push([...pixel(point), holdMs + Math.round((durationMs * (index + 1)) / rest.length)]);
		}
		if (rest.length === 0) path.push([...pixel(first), durationMs]);
		await this.driver.send('gesture', { display: this.display, path });
		await this.settle();
	}

	async drag({ x, y, width, height }: Frame, direction: Direction): Promise<void> {
		const middle = { x: x + width / 2, y: y + height / 2 };
		const reach = { x: direction === 'left' ? -1 : direction === 'right' ? 1 : 0, y: 0 };
		reach.y = direction === 'up' ? -1 : direction === 'down' ? 1 : 0;
		const point = (part: number) => ({
			x: middle.x + reach.x * part * width,
			y: middle.y + reach.y * part * height,
		});
		await this.touch([point(-0.3), point(0.3)], 300);
	}

	async setText(element: UiElement, text: string): Promise<void> {
		const isSet = await this.driver.send('setText', { display: this.display, ref: element.node.ref, text });
		if (!isSet) throw new Error(`${describe(element)} takes no text`);
		await this.settle();
	}

	async reveal(element: UiElement): Promise<void> {
		await this.driver.send('act', { display: this.display, ref: element.node.ref, action: SHOW_ON_SCREEN });
		await this.settle();
	}

	/** Lets the app answer, and waits until the picture stands still. A playing video doesn't hold it up for long. */
	private async settle(): Promise<void> {
		await delay(120);
		await this.waitForIdle({ quiet: 120, timeout: 300 });
	}

	private listed(description: string, test: (element: UiElement) => boolean): Locator {
		return this.locator({
			description,
			find: (screen) => screen.elements.filter((element) => element.listed && test(element)),
		});
	}

	private locator(query: Query): Locator {
		return new Locator(this, query);
	}
}

function isOn(element: UiElement): boolean {
	return element.checked ?? element.value === 'on';
}

export function matches(actual: string, expected: Text, isExact = false): boolean {
	if (expected instanceof RegExp) return new RegExp(expected.source, expected.flags.replace('g', '')).test(actual);
	const wanted = tidy(expected);
	return isExact ? actual === wanted : actual.toLowerCase().includes(wanted.toLowerCase());
}

function show(value: unknown): string {
	if (value instanceof RegExp) return String(value);
	if (typeof value !== 'object' || value === null) return String(JSON.stringify(value));
	const entries = Object.entries(value).map(([key, entry]) => `${key}: ${show(entry)}`);
	return `{ ${entries.join(', ')} }`;
}
