import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	root: fileURLToPath(new URL('../..', import.meta.url)),
	test: {
		include: ['test/smoke/**/*.e2e.ts'],
		globalSetup: ['test/smoke/stack.ts'],
		fileParallelism: false,
		testTimeout: 30_000,
		hookTimeout: 60_000
	}
});
