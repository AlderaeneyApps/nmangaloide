import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Use jsdom storage in each worker instead of Node's file-backed localStorage.
    execArgv: ['--no-experimental-webstorage'],
  },
});
