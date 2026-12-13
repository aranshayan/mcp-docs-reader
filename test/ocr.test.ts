import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createLocalOcr, type OcrPage } from "../src/ocr.js";
import { createServer } from "../src/server.js";
import { makePdf } from "./fixtures.js";
import { connect } from "./helpers.js";

let root: string;
const longText = Array.from({ length: 16 }, () => "X".repeat(36)).join("\n");

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "mcp-ocr-"));
  await writeFile(join(root, "mixed.pdf"), makePdf(["ID", "", ""], [0, 1]));
  await writeFile(join(root, "budget.pdf"), makePdf([longText, ""], [1]));
  await writeFile(join(root, "oversized.pdf"), makePdf(["ID", ""], [1], [0, 1]));
});

afterAll(async () => {
  if (!root) return;
  await unlink(join(root, "mixed.pdf"));
  await unlink(join(root, "budget.pdf"));
  await unlink(join(root, "oversized.pdf"));
  await rmdir(root);
});

describe("offline OCR", () => {
  it("leaves the default result shape and sparse embedded text intact", async () => {
    const h = await connect(createServer([root]));
    try {
      const result = await h.call("read_pdf", { path: "mixed.pdf" });
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.text)).toEqual({
        title: null, pageCount: 3, truncated: false,
        pages: [{ page: 1, text: "ID" }, { page: 2, text: "" }, { page: 3, text: "" }],
      });
    } finally {
      await h.close();
    }
  });

  it("OCRs only selected pages without text and flags unsuccessful recognition", async () => {
    const ocr = vi.fn<OcrPage>(async (page) => page.pageNumber === 2 ? "SCANNED TEXT" : "");
    const h = await connect(createServer([root], { ocr }));
    try {
      const first = await h.call("read_pdf", { path: "mixed.pdf", pages: "1-2" });
      expect(first.isError).toBe(false);
      expect(JSON.parse(first.text).pages).toEqual([
        { page: 1, text: "ID", source: "text" },
        { page: 2, text: "SCANNED TEXT", source: "ocr" },
      ]);
      expect(ocr.mock.calls.map(([p]) => p.pageNumber)).toEqual([2]);

      const blank = await h.call("read_pdf", { path: "mixed.pdf", pages: "3" });
      expect(blank.isError).toBe(false);
      expect(JSON.parse(blank.text)).toMatchObject({
        pages: [{ page: 3, text: "", source: "ocr" }], note: "No text recognized on page(s) 3. These pages may be blank or unreadable.",
      });
    } finally {
      await h.close();
    }
  });

  it("rejects an oversized source image instead of returning partial OCR from a smaller image", async () => {
    const ocr = vi.fn<OcrPage>(async (page) => {
      const { OPS } = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const { fnArray, argsArray } = await page.getOperatorList();
      const rasters = argsArray.filter((_, index) => fnArray[index] === OPS.paintImageXObject);
      expect(rasters.map((args) => args.slice(1, 3))).toEqual([[8, 8]]);
      return "TEXT FROM SMALLER IMAGE ONLY";
    });
    const enabled = await connect(createServer([root], { ocr }));
    const disabled = await connect(createServer([root]));
    try {
      const defaultResult = await disabled.call("read_pdf", { path: "oversized.pdf" });
      expect(defaultResult.isError).toBe(false);
      expect(JSON.parse(defaultResult.text).pages).toEqual([{ page: 1, text: "ID" }, { page: 2, text: "" }]);

      const sparse = await enabled.call("read_pdf", { path: "oversized.pdf", pages: "1" });
      expect(sparse.isError).toBe(false);
      expect(JSON.parse(sparse.text).pages).toEqual([{ page: 1, text: "ID", source: "text" }]);
      expect(ocr).not.toHaveBeenCalled();

      const result = await enabled.call("read_pdf", { path: "oversized.pdf", pages: "2" });
      expect(result).toMatchObject({
        isError: true, text: expect.stringMatching(/page 2.*32,000,000 pixels/),
      });
      expect(ocr).not.toHaveBeenCalled();
      const valid = await enabled.call("read_pdf", { path: "mixed.pdf", pages: "2" });
      expect(valid.isError).toBe(false);
      expect(JSON.parse(valid.text).pages).toEqual([{ page: 2, text: "TEXT FROM SMALLER IMAGE ONLY", source: "ocr" }]);
    } finally {
      await enabled.close();
      await disabled.close();
    }
  });

  it("does not OCR later pages after exhausting the output character budget", async () => {
    const ocr = vi.fn<OcrPage>(async () => "unexpected");
    const h = await connect(createServer([root], { ocr }));
    try {
      const result = await h.call("read_pdf", { path: "budget.pdf", max_chars: 500 });
      expect(result.isError).toBe(false);
      expect(JSON.parse(result.text)).toMatchObject({
        truncated: true, pages: [{ page: 1, text: longText.slice(0, 500), source: "text" }],
      });
      expect(ocr).not.toHaveBeenCalled();
    } finally {
      await h.close();
    }
  });

  it("forwards MCP cancellation to in-flight OCR and leaves subsequent reads usable", async () => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    let markCancelled!: () => void;
    const cancelled = new Promise<void>((resolve) => { markCancelled = resolve; });
    const ocr: OcrPage = async (_page, _factory, signal) => {
      markStarted();
      return new Promise((_, reject) => signal.addEventListener("abort", () => {
        markCancelled();
        reject(signal.reason);
      }, { once: true }));
    };
    const h = await connect(createServer([root], { ocr }));
    const controller = new AbortController();
    try {
      const request = h.client.callTool({
        name: "read_pdf", arguments: { path: "mixed.pdf", pages: "2-3" },
      }, undefined, { signal: controller.signal });
      const rejection = expect(request).rejects.toThrow();
      await started;
      const competing = await h.call("read_pdf", { path: "mixed.pdf", pages: "2" });
      expect(competing).toMatchObject({ isError: true, text: expect.stringContaining("OCR is busy") });
      controller.abort();
      await Promise.all([rejection, cancelled]);
      const text = await h.call("read_pdf", { path: "mixed.pdf", pages: "1" });
      expect(text.isError).toBe(false);
      expect(JSON.parse(text.text).pages).toEqual([{ page: 1, text: "ID", source: "text" }]);
    } finally {
      controller.abort();
      await h.close();
    }
  });

  it("fails during setup when the explicit local language pack is missing", async () => {
    await expect(createLocalOcr({ executable: process.execPath, dataDir: root, language: "fixture" }))
      .rejects.toThrow("Missing local OCR language pack: fixture.traineddata.");
  });
});
