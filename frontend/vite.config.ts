import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Honour PORT so a second instance can run alongside the first. The bridge
    // accepts localhost origins on any port.
    port: Number(process.env.PORT) || 5173,
    // One link for everything. The UI, /health, /tts and the brain socket are
    // all reached through this origin; Vite forwards the bridge routes to 8787
    // so the user never has to know a second port exists.
    proxy: {
      '/ws': {
        target: 'http://127.0.0.1:8787',
        ws: true,
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/ws/, '') || '/',
      },
      '/health': { target: 'http://127.0.0.1:8787', changeOrigin: true },
      '/tts': { target: 'http://127.0.0.1:8787', changeOrigin: true },
    },
  },
  optimizeDeps: {
    // Whisper is dynamically imported only for the local fallback. Let Vite
    // serve its WASM-backed package untouched.
    exclude: ['@huggingface/transformers'],
  },
})
