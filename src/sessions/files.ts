import { access } from 'node:fs/promises';

export async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/** Work that several sessions ask for at the same moment and that should happen once. */
export class Shared<T> {
	private readonly running = new Map<string, Promise<T>>();

	async do(key: string, work: () => Promise<T>): Promise<T> {
		const running = this.running.get(key) ?? work();
		this.running.set(key, running);
		try {
			return await running;
		} finally {
			this.running.delete(key);
		}
	}
}
