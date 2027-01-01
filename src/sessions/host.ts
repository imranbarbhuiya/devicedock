import type { ScriptResult } from './types.js';

export interface PreparedApp {
	app: string;
	bundleId: string;
	/** Opens the app's Expo dev launcher. */
	scheme?: string;
}

export interface RunningApp {
	/** What the host calls this copy. */
	id: string;
	pid?: number;
	log?: string;
}

export interface LaunchOptions {
	app: string;
	/** The name of the copy, which its data is kept under. */
	profile: string;
	device?: string;
	/** Ports of this Mac that the app connects to. */
	ports: readonly number[];
	/** The app gets a Metro address next, so a host may wait for that before it starts the app. */
	isFromMetro: boolean;
	signal: AbortSignal;
}

/** Runs copies of an app side by side. */
export interface AppHost {
	readonly platform: 'android' | 'ios';
	accepts: (path: string) => boolean;
	prepareApp: (path: string) => Promise<PreparedApp>;
	launch: (options: LaunchOptions) => Promise<RunningApp>;
	running: () => Promise<Set<string>>;
	/** Has the app's Expo dev launcher load its JavaScript from a Metro server. */
	openMetro: (id: string, scheme: string, metro: string, signal: AbortSignal) => Promise<void>;
	/** Waits for the app's first screen. */
	settle: (id: string) => Promise<void>;
	evaluate: (id: string, script: string, options?: { snapshot?: boolean; timeoutMs?: number }) => Promise<ScriptResult>;
	screenshot: (id: string, path: string) => Promise<void>;
	quit: (id: string) => Promise<void>;
	deleteProfile: (bundleId: string, profile: string) => Promise<void>;
	/** Ends the host and every app in it. */
	stop: () => Promise<void>;
}

/** Expo gives a development build the scheme `exp+<slug>`. Any of the app's own opens the dev launcher too. */
export function developmentScheme(schemes: readonly string[]): string | undefined {
	return schemes.find((scheme) => scheme.startsWith('exp+')) ?? schemes.find((scheme) => !/^https?$/.test(scheme));
}

export function launcherUrl(scheme: string, metro: string): string {
	return `${scheme}://expo-development-client/?url=${encodeURIComponent(metro)}`;
}
