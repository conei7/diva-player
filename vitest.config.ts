import { mergeConfig } from 'vite';
import { configDefaults, defineConfig } from 'vitest/config';
import viteConfig from './vite.config';

export default defineConfig(async configEnv => mergeConfig(await viteConfig(configEnv), {
  test: {
    exclude: [
      ...configDefaults.exclude,
      '**/.worktrees/**',
      '**/.npm-cache/**',
      '**/.quota-pipeline-docs/**',
    ],
    // `vitest run --coverage` measures every source file, including the ones
    // no test imports, so untested files count as 0% instead of disappearing.
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.test.{ts,tsx}', 'src/**/*.d.ts'],
      reporter: ['text-summary', 'json-summary'],
      reportsDirectory: 'coverage',
    },
  },
}));
