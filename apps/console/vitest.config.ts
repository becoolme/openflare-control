import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [vue({ template: { compilerOptions: { whitespace: 'preserve' } } })],
  resolve: {
    alias: { '~': fileURLToPath(new URL('./app', import.meta.url)) },
  },
  test: {
    environment: 'happy-dom',
    include: ['test/**/*.test.ts'],
    setupFiles: ['test/setup.ts'],
    // The default is 1 s. The browser e2e tests poll a real console and plane,
    // and a loaded CI runner can take longer than that to render a response.
    expect: { poll: { timeout: 10_000 } },
    // Node 25+ exposes its own global localStorage, which is undefined without
    // --localstorage-file and shadows happy-dom's. Keep the DOM storage.
    execArgv: ['--no-experimental-webstorage'],
  },
})
