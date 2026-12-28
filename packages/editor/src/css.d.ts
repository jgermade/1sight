declare module '*.css'
declare module '*?worker' {
  const Made: new () => Worker
  export default Made
}
declare module 'monaco-editor/internal/*'
