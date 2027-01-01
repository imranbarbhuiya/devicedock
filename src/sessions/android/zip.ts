import { Buffer } from 'node:buffer';
import { open, type FileHandle } from 'node:fs/promises';
import { promisify } from 'node:util';
import { crc32, inflateRaw } from 'node:zlib';

const LOCAL_HEADER = 0x04_03_4b_50;
const CENTRAL_HEADER = 0x02_01_4b_50;
const END_OF_DIRECTORY = 0x06_05_4b_50;
const LOCAL_SIZE = 30;
const CENTRAL_SIZE = 46;
const END_SIZE = 22;
const LONGEST_COMMENT = 0xff_ff;
const DEFLATED = 8;
/** The sizes follow the data instead of standing before it. */
const SIZES_FOLLOW = 1 << 3;
const VERSION = 20;
const CHUNK = 4 * 1_024 * 1_024;

export interface ZipEntry {
	name: string;
	/** Its record in the directory at the end of the file, without the name. */
	header: Buffer;
	compressedSize: number;
	offset: number;
}

/** Reads and rewrites an APK without unpacking it, so that it takes no tools that an operating system may lack. */
export class ZipFile {
	private constructor(
		private readonly file: FileHandle,
		readonly entries: readonly ZipEntry[],
	) {}

	static async open(path: string): Promise<ZipFile> {
		const file = await open(path, 'r');
		try {
			return new ZipFile(file, await readDirectory(file));
		} catch (error) {
			await file.close();
			throw error;
		}
	}

	async read(name: string): Promise<Buffer> {
		const entry = this.entries.find((candidate) => candidate.name === name);
		if (!entry) throw new Error(`The archive has no ${name}`);
		const data = await readAt(this.file, await this.dataStart(entry), entry.compressedSize);
		return entry.header.readUInt16LE(10) === DEFLATED ? promisify(inflateRaw)(data) : data;
	}

	/** Writes another archive with some of the entries as they are, and with new ones that are not compressed. */
	async copyTo(path: string, isKept: (name: string) => boolean, added: Record<string, Buffer> = {}): Promise<void> {
		const output = await open(path, 'w');
		try {
			const directory: Buffer[] = [];
			let position = 0;
			const write = async (data: Buffer) => {
				await output.write(data, 0, data.length, position);
				position += data.length;
			};
			for (const entry of this.entries) {
				if (!isKept(entry.name)) continue;
				const { local, central } = headers(entry.name, entry.header, position);
				directory.push(central);
				await write(local);
				const start = await this.dataStart(entry);
				for (let done = 0; done < entry.compressedSize; done += CHUNK) {
					await write(await readAt(this.file, start + done, Math.min(CHUNK, entry.compressedSize - done)));
				}
			}
			for (const [name, data] of Object.entries(added)) {
				const { local, central } = headers(name, storedHeader(data), position);
				directory.push(central);
				await write(local);
				await write(data);
			}
			const start = position;
			const records = Buffer.concat(directory);
			await write(records);
			const end = Buffer.alloc(END_SIZE);
			end.writeUInt32LE(END_OF_DIRECTORY, 0);
			end.writeUInt16LE(directory.length, 8);
			end.writeUInt16LE(directory.length, 10);
			end.writeUInt32LE(records.length, 12);
			end.writeUInt32LE(start, 16);
			await write(end);
		} finally {
			await output.close();
		}
	}

	async close(): Promise<void> {
		await this.file.close();
	}

	private async dataStart({ offset }: ZipEntry): Promise<number> {
		const header = await readAt(this.file, offset, LOCAL_SIZE);
		if (header.readUInt32LE(0) !== LOCAL_HEADER) throw new Error('The archive is damaged');
		return offset + LOCAL_SIZE + header.readUInt16LE(26) + header.readUInt16LE(28);
	}
}

async function readDirectory(file: FileHandle): Promise<ZipEntry[]> {
	const { size } = await file.stat();
	const tail = await readAt(
		file,
		Math.max(0, size - END_SIZE - LONGEST_COMMENT),
		Math.min(size, END_SIZE + LONGEST_COMMENT),
	);
	const signature = Buffer.alloc(4);
	signature.writeUInt32LE(END_OF_DIRECTORY);
	const end = tail.lastIndexOf(signature);
	if (end < 0 || end + END_SIZE > tail.length) throw new Error('This is not an archive');
	const directory = await readAt(file, tail.readUInt32LE(end + 16), tail.readUInt32LE(end + 12));
	const entries: ZipEntry[] = [];
	let at = 0;
	for (let index = 0; index < tail.readUInt16LE(end + 10); index += 1) {
		if (directory.readUInt32LE(at) !== CENTRAL_HEADER) throw new Error('The archive is damaged');
		const header = directory.subarray(at, at + CENTRAL_SIZE);
		const nameEnd = at + CENTRAL_SIZE + header.readUInt16LE(28);
		entries.push({
			name: directory.toString('utf8', at + CENTRAL_SIZE, nameEnd),
			header,
			compressedSize: header.readUInt32LE(20),
			offset: header.readUInt32LE(42),
		});
		at = nameEnd + header.readUInt16LE(30) + header.readUInt16LE(32);
	}
	return entries;
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
	const buffer = Buffer.alloc(length);
	const { bytesRead } = await file.read(buffer, 0, length, position);
	if (bytesRead !== length) throw new Error('The archive ends too soon');
	return buffer;
}

function storedHeader(data: Buffer): Buffer {
	const header = Buffer.alloc(CENTRAL_SIZE);
	header.writeUInt32LE(CENTRAL_HEADER, 0);
	header.writeUInt16LE(VERSION, 4);
	header.writeUInt16LE(VERSION, 6);
	// The first day that the format knows: 1 January 1980.
	header.writeUInt16LE(0x21, 14);
	header.writeUInt32LE(crc32(data), 16);
	header.writeUInt32LE(data.length, 20);
	header.writeUInt32LE(data.length, 24);
	return header;
}

function headers(name: string, header: Buffer, offset: number): { local: Buffer; central: Buffer } {
	const bytes = Buffer.from(name, 'utf8');
	const central = Buffer.concat([header, bytes]);
	central.writeUInt16LE(header.readUInt16LE(8) & ~SIZES_FOLLOW, 8);
	central.writeUInt16LE(bytes.length, 28);
	// Extra fields and comments say nothing that Android needs.
	central.writeUInt16LE(0, 30);
	central.writeUInt16LE(0, 32);
	central.writeUInt32LE(offset, 42);
	const local = Buffer.alloc(LOCAL_SIZE);
	local.writeUInt32LE(LOCAL_HEADER, 0);
	// Both records have these in the same order: version, flags, method, time, date, checksum, sizes and name length.
	central.copy(local, 4, 6, 30);
	return { local: Buffer.concat([local, bytes]), central };
}
