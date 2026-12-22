import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { makePdf } from "./fixtures.js";
import { connect, type Harness } from "./helpers.js";

let dir: string;
let h: Harness;

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "mcp-docs-reg-")));
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("S");
  ws.getCell("A1").value = "name";
  ws.getCell("C1").value = "total";
  ws.getCell("A2").value = "ann";
  ws.getCell("C2").value = 42;
  writeFileSync(join(dir, "gap.xlsx"), Buffer.from(await wb.xlsx.writeBuffer()));
  writeFileSync(join(dir, "long.pdf"), makePdf(Array.from({ length: 60 }, (_, i) => `page ${i + 1}`)));
  h = await connect(createServer([dir]));
});

afterAll(async () => {
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});

const read = async (name: string, args: Record<string, unknown>) => JSON.parse((await h.call(name, args)).text);

describe("regressions", () => {
  it("keeps spreadsheet columns after an empty one", async () => {
    const r = await read("read_spreadsheet", { path: "gap.xlsx" });
    expect(r.columns).toEqual(["name", "col2", "total"]);
    expect(r.rows).toEqual([["ann", null, 42]]);
    expect(r.sheets[0].columns).toBe(3);
  });

  it("flags a PDF that is longer than one call returns", async () => {
    const all = await read("read_pdf", { path: "long.pdf" });
    expect(all.pages).toHaveLength(50);
    expect(all.truncated).toBe(true);
    expect(all.note).toMatch(/50 of 60/);
    const rest = await read("read_pdf", { path: "long.pdf", pages: "51-60" });
    expect(rest.truncated).toBe(false);
  });
});
