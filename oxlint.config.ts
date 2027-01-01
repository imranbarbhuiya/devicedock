import common from '@imranbarbhuiya/oxc-config/common';
import module from '@imranbarbhuiya/oxc-config/module';
import node from '@imranbarbhuiya/oxc-config/node';
import typescript from '@imranbarbhuiya/oxc-config/typescript';
import { defineConfig } from 'oxlint';

export default defineConfig({
	extends: [common, node, typescript, module],
	ignorePatterns: ['.github/**', '.yarn/**', 'node_modules/**', 'dist/**'],
	env: {
		node: true,
	},
	options: {
		typeAware: true,
	},
	overrides: [
		{
			// The package's bin once it is built. The rule only knows dist/src/cli.js, and its fix would remove the line.
			files: ['src/cli.ts'],
			rules: { 'node-js/hashbang': 'off' },
		},
	],
});
