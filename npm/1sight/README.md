# 1sight

A visual editor for the components and pages of your sites, over files that are yours. It is also an MCP server, so an assistant can
design with you in the same files. The code goes out to Vue, React, Svelte, Astro and jq79.

Start a website or an application, or add a design to a project that is already there:

```sh
npx 1sight create my-site
```

In a project, with the version in its `package.json`, the same for everybody:

```sh
npm install --save-dev 1sight
npx 1sight src/design --editor   # the editor, in http://127.0.0.1:4310/
```

```json
{
  "scripts": {
    "design": "1sight src/design --editor",
    "build": "1sight src/design --export && vite build"
  }
}
```

`--export` writes the code once, and fails if the components have errors. For Linux with glibc (x64 and arm64) and macOS (arm64). The screenshots and
the accessibility check need Chrome or Chromium, and find the one of Playwright.

Everything else is in [the repository](https://github.com/jgermade/1sight).
