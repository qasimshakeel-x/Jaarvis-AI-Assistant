import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // The page itself only talks to this dev server (localhost:5173); Vite
    // forwards the bridge routes to 8787 so the user never has to know a
    // second port exists.
    proxy: {
      '/ws': {
        target: 'http://127.0.0.1:8787',
        ws: true,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/ws/, '') || '/',
      },
      '/health': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/tts': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/stt': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/face': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      // Panel and blade media. The page CSP only allows these origins, and the
      // bridge rewrites every remote source to them.
      '/file': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/img': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/media': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/page': { target: 'http://127.0.0.1:8787', changeOrigin: true },
    },
  },
  optimizeDeps: {
    // Whisper is dynamically imported only for the local fallback. Let Vite
    // serve its WASM-backed package untouched.
    exclude: ['@huggingface/transformers'],
  },
})
