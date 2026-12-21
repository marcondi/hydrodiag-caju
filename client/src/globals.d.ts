declare module "*.css";

declare module "*.png" {
  const src: string;
  export default src;
}

declare module "pdfjs-dist/legacy/build/pdf.worker.min.mjs" {
  // The real module exports the pdf.js parser's WorkerMessageHandler class
  // and registers it as globalThis.pdfjsWorker on evaluation; pdf.ts only
  // needs the binding to guarantee that registration (see pdf.ts header).
  export const WorkerMessageHandler: unknown;
}
