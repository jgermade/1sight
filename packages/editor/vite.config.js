import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { jq79 } from 'jq79/vite'
import { defineConfig } from 'vite'

const pathOf = (path) => fileURLToPath(new URL(path, import.meta.url))

/** Leaves the large files only with gzip, which is how the server sends them: the code editor has several megabytes. */
const compressed = {
  name: 'compressed',
  writeBundle({ dir }, bundle) {
    for (const name of Object.keys(bundle).filter((name) => /\.(js|css|wasm)$/.test(name))) {
      const file = join(dir, name)
      const content = readFileSync(file)
      if (content.length < 50_000) continue
      writeFileSync(`${file}.gz`, gzipSync(content, { level: 9 }))
      rmSync(file)
    }
  },
}

export default defineConfig({
  root: pathOf('.'),
  // Each editor can be under another path.
  base: './',
  // The server does not let the page make functions from text.
  plugins: [jq79({ safeEval: true }), compressed],
  worker: { format: 'es' },
  build: { emptyOutDir: true, target: 'esnext', rolldownOptions: { input: ['index.html', 'home.html', 'login.html'].map(pathOf) } },
})
