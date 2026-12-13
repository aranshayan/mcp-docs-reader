import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { PDFPageProxy } from "pdfjs-dist";
import { DocError } from "./files.js";

const MAX_RASTER_SIDE = 2600;
const MAX_OCR_OUTPUT = 1024 * 1024;

type Canvas = NonNullable<Parameters<PDFPageProxy["render"]>[0]["canvas"]> & {
  toBuffer(format: "image/png"): Buffer;
};
type CanvasFactory = {
  create(width: number, height: number): { canvas: Canvas };
  destroy(surface: { canvas: Canvas }): void;
};
export type OcrPage = (page: PDFPageProxy, canvasFactory: object, signal: AbortSignal) => Promise<string>;

function isLocalAbsolute(value: string): boolean {
  return path.isAbsolute(value) && !/^[\\/]{2}/.test(value);
}

async function localPath(value: string, label: string, directory = false): Promise<string> {
  if (!isLocalAbsolute(value)) throw new DocError(`${label} must be an absolute local path.`);
  const resolved = await realpath(value).catch(() => null);
  if (!resolved || !isLocalAbsolute(resolved)) throw new DocError(`${label} was not found at the configured local path.`);
  const info = await stat(resolved);
  if (directory ? !info.isDirectory() : !info.isFile()) throw new DocError(`${label} is not a ${directory ? "directory" : "file"}.`);
  return resolved;
}

export async function createLocalOcr(options: { executable: string; dataDir: string; language: string }): Promise<OcrPage> {
  const { language } = options;
  if (!/^[a-zA-Z0-9_]+$/.test(language)) throw new DocError("OCR language must be one local traineddata name, e.g. eng.");
  const executable = await localPath(options.executable, "OCR executable");
  const dataDir = await localPath(options.dataDir, "OCR data directory", true);
  const languagePack = await stat(path.join(dataDir, `${language}.traineddata`)).catch(() => null);
  if (!languagePack?.isFile() || languagePack.size === 0) throw new DocError(`Missing local OCR language pack: ${language}.traineddata.`);

  return async (page, canvasFactory, signal) => {
    signal.throwIfAborted();
    const png = await renderPage(page, canvasFactory as CanvasFactory, signal);
    return new Promise<string>((resolve, reject) => {
      const child = execFile(executable, ["stdin", "stdout", "--tessdata-dir", dataDir, "-l", language], {
        signal, windowsHide: true, killSignal: "SIGKILL", maxBuffer: MAX_OCR_OUTPUT,
        env: { ...process.env, OMP_THREAD_LIMIT: "1" },
      }, (error, stdout) => {
        if (signal.aborted) reject(signal.reason);
        else if (error) reject(new DocError(`Local OCR failed on page ${page.pageNumber}. Check Tesseract and the configured language pack.`));
        else resolve(stdout.trim());
      });
      // The child can exit before consuming its input, e.g. if cancelled.
      child.stdin?.on("error", () => {});
      child.stdin?.end(png);
    });
  };
}

async function renderPage(page: PDFPageProxy, factory: CanvasFactory, signal: AbortSignal): Promise<Buffer> {
  const base = page.getViewport({ scale: 1 });
  const longest = Math.max(base.width, base.height);
  if (!Number.isFinite(longest) || Math.min(base.width, base.height) <= 0) {
    throw new DocError(`Cannot rasterize page ${page.pageNumber}: invalid page size.`);
  }
  const scale = Math.min(3, MAX_RASTER_SIDE / longest);
  const viewport = page.getViewport({ scale });
  let surface: ReturnType<CanvasFactory["create"]>;
  try {
    surface = factory.create(
      Math.min(MAX_RASTER_SIDE, Math.ceil(viewport.width)),
      Math.min(MAX_RASTER_SIDE, Math.ceil(viewport.height)),
    );
  } catch {
    throw new DocError("Offline OCR rendering requires PDF.js's optional native canvas package.");
  }
  try {
    const render = page.render({ canvas: surface.canvas, viewport });
    const cancel = () => render.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      await render.promise;
      signal.throwIfAborted();
      return surface.canvas.toBuffer("image/png");
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  } finally {
    factory.destroy(surface);
  }
}
