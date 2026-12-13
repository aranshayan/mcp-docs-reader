import { addAbortListener } from "node:events";
import type { PDFPageProxy } from "pdfjs-dist";
import ExcelJS from "exceljs";
import { parse as parseCsv } from "csv-parse/sync";
import mammoth from "mammoth";
import TurndownService from "turndown";
import { DocError } from "./files.js";
import type { OcrPage } from "./ocr.js";

const turndown = new TurndownService({ headingStyle: "atx", bulletListMarker: "-" });
const MAX_OCR_SOURCE_PIXELS = 32_000_000;
const activeOcr = new WeakSet<OcrPage>();

type PdfPageText = { page: number; text: string; source?: "text" | "ocr" };
type PdfReadOptions = { signal: AbortSignal; maxChars: number; ocr?: OcrPage };

// PDF.js may resolve a partial operator list after the worker reports a stream error.
type WorkerMessage = { data?: { streamId?: number; reason?: { message?: unknown } } };
type WorkerPort = {
  addEventListener(name: "message", fn: (event: WorkerMessage) => void): void;
  removeEventListener(name: "message", fn: (event: WorkerMessage) => void): void;
};

async function checkRenderOperators(page: PDFPageProxy, port: WorkerPort, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let workerError: string | undefined;
  const onMessage = ({ data }: WorkerMessage) => {
    if (typeof data?.streamId === "number" && typeof data.reason?.message === "string") {
      workerError ??= data.reason.message;
    }
  };
  port.addEventListener("message", onMessage);
  let cleanup: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    const listener = addAbortListener(signal, () => reject(signal.reason));
    cleanup = () => listener[Symbol.dispose]();
  });
  try {
    await Promise.race([page.getOperatorList(), aborted]);
    signal.throwIfAborted();
    if (workerError) throw new Error(workerError);
    page.cleanup();
  } finally {
    cleanup?.();
    port.removeEventListener("message", onMessage);
  }
}

export async function pdfPages(data: Buffer, pages: (count: number) => number[], options: PdfReadOptions): Promise<{
  pageCount: number; title: string | null; pages: PdfPageText[]; truncated: boolean;
}> {
  const { signal, ocr } = options;
  signal.throwIfAborted();
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  signal.throwIfAborted();
  const worker = ocr ? pdfjs.PDFWorker.create({ verbosity: 0 }) : undefined;
  const task = pdfjs.getDocument({
    data: new Uint8Array(data), useSystemFonts: true, verbosity: 0,
    // A dropped image could otherwise look like a successful but incomplete OCR result.
    ...(worker ? { worker, maxImageSize: MAX_OCR_SOURCE_PIXELS, stopAtErrors: true } : {}),
  });
  let destruction: Promise<void> | undefined;
  const destroy = () => (destruction ??= task.destroy());
  const abort = () => { void destroy().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const doc = await task.promise.catch((e: Error) => {
      signal.throwIfAborted();
      throw new DocError(`Could not open PDF: ${e.message}`);
    });
    const meta = (await doc.getMetadata().catch(() => null)) as { info?: { Title?: string } } | null;
    const out: PdfPageText[] = [];
    let budget = options.maxChars;
    let truncated = false;
    for (const n of pages(doc.numPages)) {
      if (budget <= 0) { truncated = true; break; }
      signal.throwIfAborted();
      const page = await doc.getPage(n);
      try {
        const content = await page.getTextContent();
        let text = "";
        for (const item of content.items) {
          if ("str" in item) text += item.str + (item.hasEOL ? "\n" : " ");
        }
        text = text.replace(/[ \t]+\n/g, "\n").replace(/[ ]{2,}/g, " ").trim();
        const useOcr = ocr && !text;
        if (ocr && worker && useOcr) {
          if (activeOcr.has(ocr)) throw new DocError("OCR is busy. Retry after the current OCR page finishes.");
          activeOcr.add(ocr);
          try {
            await checkRenderOperators(page, worker.port as unknown as WorkerPort, signal);
            text = await ocr(page, doc.canvasFactory, signal);
          } catch (error) {
            signal.throwIfAborted();
            if (error instanceof DocError) throw error;
            const detail = error instanceof Error ? error.message : String(error);
            const limit = MAX_OCR_SOURCE_PIXELS.toLocaleString("en-US");
            throw new DocError(`Could not render page ${n} for OCR (source-image limit: ${limit} pixels): ${detail}`);
          } finally {
            activeOcr.delete(ocr);
          }
        }
        signal.throwIfAborted();
        out.push({ page: n, text: text.slice(0, budget), ...(ocr ? { source: useOcr ? "ocr" : "text" } : {}) });
        if (text.length > budget) truncated = true;
        budget -= text.length;
      } finally {
        page.cleanup();
      }
    }
    signal.throwIfAborted();
    return { title: meta?.info?.Title?.trim() || null, pageCount: doc.numPages, pages: out, truncated };
  } finally {
    signal.removeEventListener("abort", abort);
    try { await destroy(); } finally { worker?.destroy(); }
  }
}

export async function docx(data: Buffer, format: "markdown" | "text"): Promise<{ content: string; warnings: string[] }> {
  try {
    if (format === "text") {
      const r = await mammoth.extractRawText({ buffer: data });
      return { content: r.value.trim(), warnings: r.messages.map((m) => m.message).slice(0, 5) };
    }
    const r = await mammoth.convertToHtml({ buffer: data }, { convertImage: mammoth.images.imgElement(async () => ({ src: "" })) });
    return { content: turndown.turndown(r.value.replace(/<img[^>]*>/g, "")).trim(), warnings: r.messages.map((m) => m.message).slice(0, 5) };
  } catch (e) {
    throw new DocError(`Could not read .docx: ${(e as Error).message}`);
  }
}

export interface Table {
  sheet: string;
  totalRows: number;
  totalColumns: number;
  columns: string[];
  rows: unknown[][];
  truncated: boolean;
}

function cellValue(v: ExcelJS.CellValue): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    if ("result" in v) return cellValue((v as { result: ExcelJS.CellValue }).result);
    if ("richText" in v) return (v as { richText: Array<{ text: string }> }).richText.map((r) => r.text).join("");
    if ("text" in v) return (v as { text: string }).text;
    if ("error" in v) return String((v as { error: string }).error);
    return JSON.stringify(v);
  }
  return v;
}

export async function xlsxSheets(data: Buffer): Promise<Array<{ name: string; rows: number; columns: number }>> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(data as never).catch((e: Error) => {
    throw new DocError(`Could not read .xlsx: ${e.message}`);
  });
  return wb.worksheets.map((s) => ({ name: s.name, rows: s.actualRowCount, columns: s.actualColumnCount }));
}

export async function xlsxTable(data: Buffer, sheet: string | undefined, startRow: number, maxRows: number): Promise<Table> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(data as never).catch((e: Error) => {
    throw new DocError(`Could not read .xlsx: ${e.message}`);
  });
  const ws = sheet ? wb.getWorksheet(sheet) : wb.worksheets[0];
  if (!ws) throw new DocError(`Sheet "${sheet}" not found. Available: ${wb.worksheets.map((s) => s.name).join(", ")}.`);
  const width = ws.actualColumnCount;
  const all: unknown[][] = [];
  ws.eachRow({ includeEmpty: false }, (row) => {
    all.push(Array.from({ length: width }, (_, i) => cellValue(row.getCell(i + 1).value)));
  });
  const [header = [], ...body] = all;
  const slice = body.slice(startRow, startRow + maxRows);
  return {
    sheet: ws.name,
    totalRows: body.length,
    totalColumns: width,
    columns: header.map((h, i) => (h === null ? `col${i + 1}` : String(h))),
    rows: slice,
    truncated: startRow + slice.length < body.length,
  };
}

export function csvTable(data: Buffer, startRow: number, maxRows: number, delimiter?: string): Table {
  const text = data.toString("utf8").replace(/^﻿/, "");
  const firstLine = text.split("\n", 1)[0] ?? "";
  const delim = delimiter ?? ([",", ";", "\t", "|"].map((d) => [d, firstLine.split(d).length] as const).sort((a, b) => b[1] - a[1])[0]![0]);
  let records: string[][];
  try {
    records = parseCsv(text, { delimiter: delim, relax_column_count: true, skip_empty_lines: true, relax_quotes: true });
  } catch (e) {
    throw new DocError(`Could not parse CSV: ${(e as Error).message}`);
  }
  const [header = [], ...body] = records;
  const slice = body.slice(startRow, startRow + maxRows);
  return { sheet: "csv", totalRows: body.length, totalColumns: header.length, columns: header, rows: slice, truncated: startRow + slice.length < body.length };
}
