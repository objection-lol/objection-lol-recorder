import { defineConfig } from 'vite';

// https://vitejs.dev/config
export default defineConfig({
  define: {
    // ws (Puppeteer's connection to the renderer) tries optional native modules in try/catch. Once
    // bundled, those requires resolve to empty stubs instead of throwing, and ws then calls
    // functions that don't exist ("mask is not a function"). Use its pure-JS code paths.
    'process.env.WS_NO_BUFFER_UTIL': JSON.stringify('1'),
    'process.env.WS_NO_UTF_8_VALIDATE': JSON.stringify('1'),
  },
});
