// Vite's `?inline` import: the stylesheet's text (vite.bundle.config.ts).
declare module '*.css?inline' {
  const css: string;
  export default css;
}
