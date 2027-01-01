const KEY_CODES: Record<string, number> = {
	Back: 4,
	ArrowUp: 19,
	ArrowDown: 20,
	ArrowLeft: 21,
	ArrowRight: 22,
	Tab: 61,
	Space: 62,
	Enter: 66,
	Backspace: 67,
	PageUp: 92,
	PageDown: 93,
	Escape: 111,
	Delete: 112,
	Home: 122,
	End: 123,
};

/** Android wants the general bit of a modifier and the one of its left key. */
const MODIFIERS: Record<string, number> = {
	Shift: 0x1 | 0x40,
	Alt: 0x2 | 0x10,
	Control: 0x10_00 | 0x20_00,
	Meta: 0x1_00_00 | 0x2_00_00,
};

/** Reads Playwright's key names, such as "Enter" and "Control+a". */
export function parseKey(keys: string): { code: number; meta: number } {
	const names = keys.split('+');
	const name = names.pop() ?? '';
	let meta = 0;
	for (const modifier of names) {
		const bits = MODIFIERS[modifier];
		if (bits === undefined) throw new Error(`Unknown modifier '${modifier}'. Use ${Object.keys(MODIFIERS).join(', ')}`);
		meta |= bits;
	}
	const code = KEY_CODES[name] ?? characterCode(name);
	if (code === undefined) {
		throw new Error(`Unknown key '${name}'. Use a letter, a digit or ${Object.keys(KEY_CODES).join(', ')}`);
	}
	return { code, meta };
}

function characterCode(name: string): number | undefined {
	if (/^[a-z]$/i.test(name)) return 29 + (name.toLowerCase().codePointAt(0) ?? 0) - 97;
	if (/^\d$/.test(name)) return 7 + Number(name);
	return undefined;
}
