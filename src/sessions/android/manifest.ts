import { Buffer } from 'node:buffer';

const STRING_POOL = 0x00_01;
const TABLE = 0x00_02;
const XML = 0x00_03;
const START_ELEMENT = 0x01_02;
const END_ELEMENT = 0x01_03;
const TABLE_PACKAGE = 0x02_00;
const TYPE_STRING = 0x03;
const UTF8_FLAG = 1 << 8;
const NONE = 0xff_ff_ff_ff;
const PACKAGE_NAME_BYTES = 256;

const COMPONENTS = new Set(['activity', 'activity-alias', 'application', 'provider', 'receiver', 'service']);
const PERMISSIONS = new Set(['permission', 'permission-group', 'permission-tree', 'uses-permission']);
const CLASS_ATTRIBUTES = new Set([
	'name',
	'targetActivity',
	'backupAgent',
	'appComponentFactory',
	'manageSpaceActivity',
]);
const PERMISSION_ATTRIBUTES = new Set(['permission', 'readPermission', 'writePermission']);

interface Attribute {
	name: string;
	value?: string;
	offset: number;
}

interface Element {
	name: string;
	/** The element it is in. */
	parent?: string;
	attributes: Attribute[];
}

interface StringPool {
	offset: number;
	size: number;
	isUtf8: boolean;
	strings: string[];
}

export interface AppManifest {
	applicationId: string;
	/** The URL schemes that open the app. */
	schemes: string[];
}

/** Reads what DeviceDock needs to know from the binary `AndroidManifest.xml` of an APK. */
export function readManifest(data: Buffer): AppManifest {
	const elements = readElements(data, readPool(data));
	const applicationId = attribute(elements, 'manifest', 'package')[0]?.value;
	if (!applicationId) throw new Error('The Android manifest names no package');
	// The schemes under `queries` are those of other apps.
	const filters = elements.filter(({ parent }) => parent?.startsWith('activity'));
	return {
		applicationId,
		schemes: [...new Set(attribute(filters, 'data', 'scheme').flatMap(({ value }) => value ?? []))],
	};
}

/**
 * Gives an app another application ID. Names that Android wants to be unique on a device move to the new ID, and class
 * names keep the old one, because the code isn't touched.
 */
export function renameManifest(data: Buffer, applicationId: string): Buffer {
	const pool = readPool(data);
	const elements = readElements(data, pool);
	const original = readManifest(data).applicationId;
	const result = Buffer.from(data);
	const added: string[] = [];
	const indexes = new Map<string, number>();
	for (const element of elements) {
		for (const { name, value, offset } of element.attributes) {
			if (value === undefined) continue;
			const renamed = renameValue({ element: element.name, name, value, original, applicationId });
			if (renamed === value) continue;
			let index = indexes.get(renamed);
			if (index === undefined) {
				index = pool.strings.length + added.length;
				indexes.set(renamed, index);
				added.push(renamed);
			}
			result.writeUInt32LE(index, offset + 8);
			result.writeUInt32LE(index, offset + 16);
		}
	}
	const grown = Buffer.concat([
		result.subarray(0, pool.offset),
		appendStrings(result.subarray(pool.offset, pool.offset + pool.size), added, pool.isUtf8),
		result.subarray(pool.offset + pool.size),
	]);
	grown.writeUInt32LE(grown.length, 4);
	return grown;
}

/** Apps look their resources up by application ID, so the table has to carry the new one. */
export function renameResources(data: Buffer, original: string, applicationId: string): Buffer {
	if (data.readUInt16LE(0) !== TABLE) throw new Error('resources.arsc is not a resource table');
	const name = Buffer.from(applicationId, 'utf16le');
	if (name.length > PACKAGE_NAME_BYTES - 2) throw new Error(`The application ID '${applicationId}' is too long`);
	const result = Buffer.from(data);
	for (const { type, offset } of chunks(result, result.readUInt16LE(2), result.length)) {
		if (type !== TABLE_PACKAGE) continue;
		const field = result.subarray(offset + 12, offset + 12 + PACKAGE_NAME_BYTES);
		if (field.toString('utf16le').split('\0')[0] !== original) continue;
		field.fill(0);
		name.copy(field);
	}
	return result;
}

interface Value {
	element: string;
	name: string;
	value: string;
	original: string;
	applicationId: string;
}

function renameValue({ element, name, value, original, applicationId }: Value): string {
	const move = (text: string) =>
		text === original || text.startsWith(`${original}.`) ? applicationId + text.slice(original.length) : text;
	if (element === 'manifest' && name === 'package') return applicationId;
	if (name === 'authorities') return value.split(';').map(move).join(';');
	if (name === 'taskAffinity' || PERMISSION_ATTRIBUTES.has(name)) return move(value);
	if (PERMISSIONS.has(element) && name === 'name') return move(value);
	if (COMPONENTS.has(element) && CLASS_ATTRIBUTES.has(name)) {
		// A short class name counts from the application ID, which is about to change.
		if (value.startsWith('.')) return original + value;
		if (!value.includes('.')) return `${original}.${value}`;
	}
	return value;
}

function attribute(elements: readonly Element[], element: string, name: string): Attribute[] {
	return elements
		.filter((candidate) => candidate.name === element)
		.flatMap(({ attributes }) => attributes.filter((candidate) => candidate.name === name));
}

function* chunks(data: Buffer, start: number, end: number): Generator<{ type: number; offset: number; size: number }> {
	let offset = start;
	while (offset + 8 <= end) {
		const size = data.readUInt32LE(offset + 4);
		if (size < 8 || offset + size > end) throw new Error('The APK holds a damaged resource file');
		yield { type: data.readUInt16LE(offset), offset, size };
		offset += size;
	}
}

function readPool(data: Buffer): StringPool {
	if (data.length < 8 || data.readUInt16LE(0) !== XML) {
		throw new Error('AndroidManifest.xml is not a compiled manifest');
	}
	const pool = [...chunks(data, data.readUInt16LE(2), data.length)].find(({ type }) => type === STRING_POOL);
	if (!pool) throw new Error('The Android manifest has no strings');
	const { offset, size } = pool;
	const count = data.readUInt32LE(offset + 8);
	const isUtf8 = (data.readUInt32LE(offset + 16) & UTF8_FLAG) !== 0;
	const first = offset + data.readUInt32LE(offset + 20);
	const table = offset + data.readUInt16LE(offset + 2);
	const strings = Array.from({ length: count }, (_, index) =>
		readString(data, first + data.readUInt32LE(table + index * 4), isUtf8),
	);
	return { offset, size, isUtf8, strings };
}

/** Lengths take one unit, or two when the first has its top bit set. */
function readString(data: Buffer, start: number, isUtf8: boolean): string {
	if (isUtf8) {
		const bytesAt = start + (data.readUInt8(start) & 0x80 ? 2 : 1);
		const head = data.readUInt8(bytesAt);
		const isLong = (head & 0x80) !== 0;
		const length = isLong ? ((head & 0x7f) << 8) | data.readUInt8(bytesAt + 1) : head;
		const text = bytesAt + (isLong ? 2 : 1);
		return data.toString('utf8', text, text + length);
	}
	const head = data.readUInt16LE(start);
	const isLong = (head & 0x80_00) !== 0;
	const length = isLong ? (head & 0x7f_ff) * 0x1_00_00 + data.readUInt16LE(start + 2) : head;
	const text = start + (isLong ? 4 : 2);
	return data.toString('utf16le', text, text + length * 2);
}

function writeString(text: string, isUtf8: boolean): Buffer {
	if (!isUtf8) {
		if (text.length > 0x7f_ff) throw new Error('A manifest string is too long');
		const result = Buffer.alloc(text.length * 2 + 4);
		result.writeUInt16LE(text.length, 0);
		result.write(text, 2, 'utf16le');
		return result;
	}
	const bytes = Buffer.from(text, 'utf8');
	return Buffer.concat([utf8Length(text.length), utf8Length(bytes.length), bytes, Buffer.alloc(1)]);
}

function utf8Length(length: number): Buffer {
	if (length > 0x7f_ff) throw new Error('A manifest string is too long');
	return Buffer.from(length > 0x7f ? [0x80 | (length >> 8), length & 0xff] : [length]);
}

/** New strings go last: the first ones are tied to attribute IDs by position. */
function appendStrings(pool: Buffer, added: readonly string[], isUtf8: boolean): Buffer {
	const headerSize = pool.readUInt16LE(2);
	const count = pool.readUInt32LE(8);
	const styleCount = pool.readUInt32LE(12);
	const stringsStart = pool.readUInt32LE(20);
	const stylesStart = pool.readUInt32LE(24);
	const stringsEnd = styleCount > 0 ? stylesStart : pool.length;
	const extra = added.map((text) => writeString(text, isUtf8));
	const offsets = Buffer.alloc(added.length * 4);
	let position = stringsEnd - stringsStart;
	for (const [index, text] of extra.entries()) {
		offsets.writeUInt32LE(position, index * 4);
		position += text.length;
	}
	const padding = Buffer.alloc((4 - (position % 4)) % 4);
	const result = Buffer.concat([
		pool.subarray(0, headerSize + count * 4),
		offsets,
		pool.subarray(headerSize + count * 4, stringsEnd),
		...extra,
		padding,
		pool.subarray(stringsEnd),
	]);
	result.writeUInt32LE(result.length, 4);
	result.writeUInt32LE(count + added.length, 8);
	result.writeUInt32LE(stringsStart + offsets.length, 20);
	if (styleCount > 0) result.writeUInt32LE(stringsStart + offsets.length + position + padding.length, 24);
	return result;
}

function readElements(data: Buffer, { strings }: StringPool): Element[] {
	const elements: Element[] = [];
	const open: string[] = [];
	for (const { type, offset } of chunks(data, data.readUInt16LE(2), data.length)) {
		if (type === END_ELEMENT) open.pop();
		if (type !== START_ELEMENT) continue;
		const body = offset + data.readUInt16LE(offset + 2);
		const first = body + data.readUInt16LE(body + 8);
		const size = data.readUInt16LE(body + 10);
		const attributes = Array.from({ length: data.readUInt16LE(body + 12) }, (_, index) => {
			const at = first + index * size;
			const isString = data.readUInt8(at + 15) === TYPE_STRING && data.readUInt32LE(at + 8) !== NONE;
			return {
				name: strings[data.readUInt32LE(at + 4)] ?? '',
				value: isString ? strings[data.readUInt32LE(at + 16)] : undefined,
				offset: at,
			};
		});
		const name = strings[data.readUInt32LE(body + 4)] ?? '';
		// An intent filter says nothing by itself, so what is in it counts as in its activity.
		const parent = open.findLast((ancestor) => ancestor !== 'intent-filter' && ancestor !== 'intent');
		elements.push({ name, parent, attributes });
		open.push(name);
	}
	return elements;
}
