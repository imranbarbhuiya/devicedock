/** A node of Android's accessibility tree, as the driver sends it. Flags that don't hold are left out. */
export interface RawNode {
	ref: number;
	/** Its place among its siblings, from back to front. */
	order: number;
	bounds: [left: number, top: number, right: number, bottom: number];
	class?: string;
	label?: string;
	text?: string;
	hint?: string;
	id?: string;
	state?: string;
	error?: string;
	role?: string;
	range?: number;
	visible?: true;
	important?: true;
	clickable?: true;
	longClickable?: true;
	checkable?: true;
	checked?: true;
	selected?: true;
	disabled?: true;
	focused?: true;
	editable?: true;
	password?: true;
	scrollable?: true;
	heading?: true;
	list?: true;
	children?: RawNode[];
}

export interface RawWindow {
	title?: string;
	type: number;
	package: string;
	root: RawNode;
}

export interface Frame {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface UiElement {
	ref: string;
	role: string;
	name: string;
	value?: string;
	placeholder?: string;
	id?: string;
	error?: string;
	selected: boolean;
	checked?: boolean;
	disabled: boolean;
	focused: boolean;
	visible: boolean;
	/** What lies over its middle and would take a tap there. */
	coveredBy?: string;
	frame: Frame;
	/** Listed in snapshots. The others are parts of an element that carries their text, and are found only by test ID. */
	listed: boolean;
	depth: number;
	node: RawNode;
}

const INPUT_METHOD_WINDOW = 2;
const CLASS_ROLES: readonly (readonly [suffix: string, role: string])[] = [
	['ToggleButton', 'switch'],
	['Switch', 'switch'],
	['SwitchCompat', 'switch'],
	['CheckBox', 'checkbox'],
	['RadioButton', 'radio'],
	['SeekBar', 'slider'],
	['ImageButton', 'button'],
	['Button', 'button'],
];
const DESCRIBED_ROLES = new Set([
	'button',
	'heading',
	'image',
	'link',
	'menu',
	'menuitem',
	'tab',
	'checkbox',
	'switch',
]);

/** What is on the display, from the front window to the back one, in reading order. */
export class Screen {
	readonly elements: UiElement[] = [];
	private readonly parents = new Map<RawNode, RawNode>();
	private readonly roots: RawNode[];

	constructor(
		windows: readonly RawWindow[],
		private readonly scale: number,
	) {
		this.roots = windows.filter(({ type }) => type !== INPUT_METHOD_WINDOW).map(({ root }) => root);
		for (const root of this.roots) this.link(root);
		for (const root of this.roots) this.read(root, 0, false);
		for (const element of this.elements) {
			if (!element.visible) continue;
			const { x, y, width, height } = element.frame;
			element.coveredBy = this.cover(element, x + width / 2, y + height / 2);
			// Nobody can tap it or tell what it is.
			if (element.coveredBy && !element.name && !element.id) element.listed = false;
		}
	}

	/** Names what would take a tap at this point instead of the element. */
	cover(element: UiElement, x: number, y: number): string | undefined {
		const hit = this.front(x * this.scale, y * this.scale, element.node);
		if (!hit || this.isWithin(hit, element.node) || this.isWithin(element.node, hit)) return undefined;
		return describe(toElement(hit, this.scale, 0, true));
	}

	/** The scrollable views around a node, the closest first. */
	scrollers(node: RawNode): RawNode[] {
		const found: RawNode[] = [];
		for (let at = this.parents.get(node); at; at = this.parents.get(at)) if (at.scrollable) found.push(at);
		return found;
	}

	largestScroller(): RawNode | undefined {
		const all: RawNode[] = [];
		const collect = (node: RawNode) => {
			if (node.scrollable && node.visible) all.push(node);
			for (const child of node.children ?? []) collect(child);
		};
		const front = this.roots[0];
		if (front) collect(front);
		// Of equally large ones, the innermost is the one that moves.
		return all.toSorted((a, b) => area(a) - area(b)).at(-1);
	}

	frame(node: RawNode): Frame {
		return toFrame(node, this.scale);
	}

	toString({ all = false }: { all?: boolean } = {}): string {
		const lines = this.elements
			.filter((element) => element.listed && (all || element.visible))
			.map((element) => '  '.repeat(element.depth) + describe(element, true));
		return lines.length > 0 ? lines.join('\n') : '(nothing on screen has a name)';
	}

	private link(node: RawNode): void {
		for (const child of node.children ?? []) {
			this.parents.set(child, node);
			this.link(child);
		}
	}

	private read(node: RawNode, depth: number, isPart: boolean): void {
		const element = toElement(node, this.scale, depth, false);
		const isControl = canAct(node);
		// A view that only catches taps around a form is not one element with all that is in it.
		const isWhole = isControl && !contains(node, (child) => Boolean(child.editable ?? child.scrollable));
		if (isWhole && !element.name) element.name = ownTexts(node).join(' ');
		const isNamed = Boolean(element.name || element.value || element.placeholder);
		const isScroller = Boolean(node.scrollable && element.id);
		element.listed =
			Boolean(node.important) && (isControl ? isWhole || isNamed : !isPart && (isNamed || isScroller)) && hasArea(node);
		if (element.listed || element.id) this.elements.push(element);
		const isInside = isPart || (isWhole && element.listed);
		for (const child of node.children ?? []) this.read(child, element.listed ? depth + 1 : depth, isInside);
	}

	/** What takes a touch at this point, or the node that is asked about if nothing in front of it does. */
	private front(x: number, y: number, asked: RawNode): RawNode | undefined {
		const search = (node: RawNode): RawNode | undefined => {
			for (const child of (node.children ?? []).toSorted((a, b) => b.order - a.order)) {
				const found = search(child);
				if (found) return found;
			}
			const [left, top, right, bottom] = node.bounds;
			const isHere = node.visible && x >= left && x < right && y >= top && y < bottom;
			return node === asked || (isHere && (canAct(node) || node.scrollable)) ? node : undefined;
		};
		for (const root of this.roots) {
			const found = search(root);
			if (found) return found;
		}
		return undefined;
	}

	private isWithin(node: RawNode, container: RawNode): boolean {
		for (let at: RawNode | undefined = node; at; at = this.parents.get(at)) if (at === container) return true;
		return false;
	}
}

/** One element as a snapshot shows it. */
export function describe(element: UiElement, withRef = false): string {
	const { ref, role, name, value, placeholder, id, error } = element;
	const parts = withRef ? [ref, role] : [role];
	if (name) parts.push(quote(name));
	if (value) parts.push(`value=${quote(value)}`);
	if (placeholder && placeholder !== name) parts.push(`placeholder=${quote(placeholder)}`);
	if (id) parts.push(/\s/.test(id) ? `#${quote(id)}` : `#${id}`);
	if (error) parts.push(`error=${quote(error)}`);
	for (const state of ['selected', 'checked', 'disabled', 'focused'] as const) if (element[state]) parts.push(state);
	if (!element.visible) parts.push('offscreen');
	if (withRef && element.coveredBy) parts.push(`covered by ${element.coveredBy}`);
	return parts.join(' ');
}

export function tidy(text: string): string {
	return text.replaceAll(/\s+/g, ' ').trim();
}

function toElement(node: RawNode, scale: number, depth: number, isListed: boolean): UiElement {
	const role = roleOf(node);
	const isField = Boolean(node.editable);
	const isToggle = Boolean(node.checkable);
	let value = isField ? node.text : node.state;
	if (isToggle) value = role === 'switch' ? (node.checked ? 'on' : 'off') : undefined;
	if (role === 'slider' && value === undefined && node.range !== undefined) value = String(node.range);
	return {
		ref: `e${node.ref}`,
		role,
		name: tidy(node.label ?? (isField ? (node.hint ?? '') : (node.text ?? ''))),
		value: value === undefined ? undefined : tidy(value),
		placeholder: isField && !node.text ? node.hint : undefined,
		// A native view's ID is "package:id/name". React Native's test IDs come as they are.
		id: node.id?.replace(/^[\w.]+:id\//, ''),
		error: node.error,
		selected: Boolean(node.selected),
		checked: isToggle && role !== 'switch' ? Boolean(node.checked) : undefined,
		disabled: Boolean(node.disabled),
		focused: Boolean(node.focused),
		visible: Boolean(node.visible) && hasArea(node),
		frame: toFrame(node, scale),
		listed: isListed,
		depth,
		node,
	};
}

function roleOf(node: RawNode): string {
	const simpleClass = node.class?.split('.').at(-1) ?? '';
	if (node.editable) return simpleClass.includes('Search') ? 'searchbox' : 'textbox';
	const described = node.role?.toLowerCase().replaceAll(' ', '') ?? '';
	if (DESCRIBED_ROLES.has(described)) return described;
	const known = CLASS_ROLES.find(([suffix]) => simpleClass.endsWith(suffix));
	if (known) return known[1];
	if (node.heading) return 'heading';
	if (canAct(node)) return 'element';
	if (simpleClass.endsWith('ImageView')) return 'image';
	if (node.scrollable) return 'list';
	return (node.text ?? node.label) ? 'text' : 'element';
}

function canAct(node: RawNode): boolean {
	return Boolean(node.clickable ?? node.longClickable ?? node.editable ?? node.checkable);
}

/** The texts within a control, except those of other controls in it. */
function ownTexts(node: RawNode): string[] {
	return (node.children ?? []).flatMap((child) => {
		if (canAct(child)) return [];
		const text = tidy(child.label ?? child.text ?? '');
		return text ? [text] : ownTexts(child);
	});
}

function contains(node: RawNode, test: (node: RawNode) => boolean): boolean {
	return (node.children ?? []).some((child) => test(child) || contains(child, test));
}

function area({ bounds: [left, top, right, bottom] }: RawNode): number {
	return Math.max(0, right - left) * Math.max(0, bottom - top);
}

function hasArea(node: RawNode): boolean {
	return area(node) > 0;
}

function toFrame({ bounds: [left, top, right, bottom] }: RawNode, scale: number): Frame {
	return { x: left / scale, y: top / scale, width: (right - left) / scale, height: (bottom - top) / scale };
}

function quote(text: string): string {
	return JSON.stringify(text);
}
