import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

function computerUseDevReload() {
  const root = path.resolve(import.meta.dirname)
  const watched = [
    path.resolve(root, 'src-tauri/resources/computer-use'),
    path.resolve(root, 'src-tauri/resources/gui-extension.ts'),
    path.resolve(root, 'src-tauri/src/ax.rs'),
    path.resolve(root, 'src-tauri/src/fast_ax.rs'),
    path.resolve(root, 'src-tauri/src/bin/ax_control.rs'),
  ]
  return {
    name: 'orbit-computer-use-dev-reload',
    apply: 'serve' as const,
    configureServer(server: { watcher: { add: (paths: string[]) => void; on: (event: string, callback: (file: string) => void) => void }; ws: { send: (payload: { type: string; path: string }) => void } }) {
      server.watcher.add(watched)
      let timer: ReturnType<typeof setTimeout> | undefined
      server.watcher.on('change', file => {
        if (!watched.some(rootPath => file === rootPath || file.startsWith(`${rootPath}${path.sep}`))) return
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => server.ws.send({ type: 'full-reload', path: '*' }), 800)
      })
    },
  }
}

// Tauri 2 official Vite guide: docs/SOURCES.md (T1).
export default defineConfig({
  plugins: [react(), tailwindcss(), computerUseDevReload()],
  resolve: {
    alias: { '@': path.resolve(import.meta.dirname, './src') },
    dedupe: ['react', 'react-dom'],
  },
  clearScreen: false,
  optimizeDeps: { exclude: ['img-auto-parallax', 'onnxruntime-web', 'onnxruntime-web/webgpu'] },
  // 高亮 Worker 要懒加载 shiki 的语法/主题：IIFE 的 Worker 无法分包，会把
  // 全部语言内联成一个 10MB 的产物。ESM Worker 让每个语言仍是独立 chunk，
  // 用到才取（所有 `new Worker` 调用点本来就带 `{ type: "module" }`）。
  worker: { format: 'es' },
  build: { rollupOptions: { input: { main: path.resolve(import.meta.dirname, 'index.html'), quickComposer: path.resolve(import.meta.dirname, 'quick-composer.html'), companion: path.resolve(import.meta.dirname, 'companion.html'), splash: path.resolve(import.meta.dirname, 'splash.html') } } },
  server: { port: Number(process.env.ORBIT_DEV_PORT ?? 5191), strictPort: true, host: '127.0.0.1', watch: { ignored: ['**/src-tauri/target/**', path.join(import.meta.dirname, 'work', '**'), path.join(import.meta.dirname, 'references', '**')] } },
})
