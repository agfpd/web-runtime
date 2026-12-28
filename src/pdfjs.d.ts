// These two imports are raw text assets in the Bun server, not JS modules.
declare module '*/vendor/pdfjs/pdf-display.js' {
  const source: string
  export default source
}
declare module '*/vendor/pdfjs/pdf-worker.mjs' {
  const source: string
  export default source
}
