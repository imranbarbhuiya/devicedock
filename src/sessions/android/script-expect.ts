import { isDeepStrictEqual } from 'node:util';

import { Locator, matches } from './script-api.js';

import type { UiElement } from './screen.js';

interface Waiting {
	timeout?: number;
}

type Text = RegExp | string;

/** Assertions about an element try again until they hold. */
class LocatorAssertions {
	constructor(
		private readonly locator: Locator,
		private readonly isNegated = false,
	) {}

	get not(): LocatorAssertions {
		return new LocatorAssertions(this.locator, !this.isNegated);
	}

	async toBeVisible(options?: Waiting): Promise<void> {
		await this.check('be visible', options, (found) => this.locator.only(found)?.visible ?? false);
	}

	async toBeHidden(options?: Waiting): Promise<void> {
		await this.check('be hidden', options, (found) => !found.some(({ visible }) => visible));
	}

	async toBeAttached(options?: Waiting): Promise<void> {
		await this.check('exist', options, (found) => this.locator.only(found) !== undefined);
	}

	async toHaveCount(count: number, options?: Waiting): Promise<void> {
		await this.check(`match ${count} times`, options, (found) => found.length === count);
	}

	async toBeEnabled(options?: Waiting): Promise<void> {
		await this.element('be enabled', options, ({ disabled }) => !disabled);
	}

	async toBeDisabled(options?: Waiting): Promise<void> {
		await this.element('be disabled', options, ({ disabled }) => disabled);
	}

	async toBeSelected(options?: Waiting): Promise<void> {
		await this.element('be selected', options, ({ selected }) => selected);
	}

	async toBeChecked(options?: Waiting): Promise<void> {
		await this.element('be checked', options, ({ checked, value }) => checked ?? value === 'on');
	}

	async toBeFocused(options?: Waiting): Promise<void> {
		await this.element('be focused', options, ({ focused }) => focused);
	}

	async toHaveText(text: Text, options?: Waiting): Promise<void> {
		await this.element(`have the text ${text}`, options, ({ name }) => matches(name, text, true));
	}

	async toContainText(text: Text, options?: Waiting): Promise<void> {
		await this.element(`contain the text ${text}`, options, ({ name }) => matches(name, text));
	}

	async toHaveValue(value: Text, options?: Waiting): Promise<void> {
		await this.element(`have the value ${value}`, options, (element) => matches(element.value ?? '', value, true));
	}

	/** Negated too, this needs the element. */
	private async element(
		goal: string,
		options: Waiting | undefined,
		test: (element: UiElement) => boolean,
	): Promise<void> {
		await this.until(goal, options, (found) => {
			const element = this.locator.only(found);
			return element !== undefined && test(element) !== this.isNegated;
		});
	}

	private async check(
		goal: string,
		options: Waiting | undefined,
		test: (found: UiElement[]) => boolean,
	): Promise<void> {
		await this.until(goal, options, (found) => test(found) !== this.isNegated);
	}

	private async until(
		goal: string,
		options: Waiting | undefined,
		test: (found: UiElement[]) => boolean,
	): Promise<void> {
		await this.locator.until(
			options ?? {},
			`${this.isNegated ? 'not ' : ''}${goal}`,
			(found) => test(found) || undefined,
		);
	}
}

class ValueAssertions {
	constructor(
		private readonly actual: unknown,
		private readonly isNegated = false,
	) {}

	get not(): ValueAssertions {
		return new ValueAssertions(this.actual, !this.isNegated);
	}

	toBe(expected: unknown): void {
		this.check('be', expected, Object.is(this.actual, expected));
	}

	toEqual(expected: unknown): void {
		this.check('equal', expected, isDeepStrictEqual(this.actual, expected));
	}

	toContain(expected: unknown): void {
		const { actual } = this;
		const isContained =
			typeof actual === 'string'
				? actual.includes(String(expected))
				: Array.isArray(actual) && actual.includes(expected);
		this.check('contain', expected, isContained);
	}

	toMatch(expected: Text): void {
		this.check('match', String(expected), matches(String(this.actual), expected));
	}

	toHaveLength(expected: number): void {
		this.check('have the length', expected, (this.actual as { length?: number } | undefined)?.length === expected);
	}

	toBeTruthy(): void {
		this.check('be', 'truthy', Boolean(this.actual));
	}

	toBeFalsy(): void {
		this.check('be', 'falsy', !this.actual);
	}

	toBeNull(): void {
		this.check('be', null, this.actual === null);
	}

	toBeDefined(): void {
		this.check('be', 'defined', this.actual !== undefined);
	}

	toBeUndefined(): void {
		this.check('be', undefined, this.actual === undefined);
	}

	toBeGreaterThan(expected: number): void {
		this.check('be greater than', expected, Number(this.actual) > expected);
	}

	toBeGreaterThanOrEqual(expected: number): void {
		this.check('be at least', expected, Number(this.actual) >= expected);
	}

	toBeLessThan(expected: number): void {
		this.check('be less than', expected, Number(this.actual) < expected);
	}

	toBeLessThanOrEqual(expected: number): void {
		this.check('be at most', expected, Number(this.actual) <= expected);
	}

	private check(verb: string, expected: unknown, holds: boolean): void {
		if (holds !== this.isNegated) return;
		const not = this.isNegated ? 'not ' : '';
		throw new Error(`Expected ${JSON.stringify(this.actual)} to ${not}${verb} ${JSON.stringify(expected)}`);
	}
}

export function expect(actual: Locator): LocatorAssertions;
export function expect(actual: unknown): ValueAssertions;
export function expect(actual: unknown): LocatorAssertions | ValueAssertions {
	return actual instanceof Locator ? new LocatorAssertions(actual) : new ValueAssertions(actual);
}
