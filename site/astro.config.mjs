import { defineConfig } from 'astro/config'

export default defineConfig({
  site: 'https://jgermade.github.io',
  base: '/1sight',
  devToolbar: { enabled: false },
  // The one of the root is older, of another package.
  vite: { resolve: { noExternal: ['cookie'] } },
})
