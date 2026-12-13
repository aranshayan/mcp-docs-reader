#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createLocalOcr } from "./ocr.js";
import { createServer } from "./server.js";
import { NAME, VERSION } from "./version.js";

const HELP = `mcp-docs-reader — read PDF, Word, Excel and CSV files over MCP

Usage: npx @aranshayan/mcp-docs-reader [--root <dir> ...]

  --root <dir>   folder whose documents may be read (repeatable; default: current directory)
                 also: MCP_DOCS_ROOTS (separated by ${path.delimiter})
  --ocr                       OCR empty text layers using a trusted local Tesseract binary
  --ocr-executable <path>     absolute executable path required with --ocr
  --ocr-data <dir>             absolute local directory with .traineddata files
  --ocr-language <name>        language pack basename (default: eng)
  -h, --help   -v, --version
`;

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      root: { type: "string", multiple: true },
      ocr: { type: "boolean" },
      "ocr-executable": { type: "string" },
      "ocr-data": { type: "string" },
      "ocr-language": { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) return void process.stdout.write(HELP);
  if (values.version) return void process.stdout.write(`${NAME} ${VERSION}\n`);
  const roots = (values.root?.length ? values.root : (process.env.MCP_DOCS_ROOTS ?? "").split(path.delimiter).filter(Boolean)).map((r) => path.resolve(r));
  if (roots.length === 0) roots.push(process.cwd());

  const executable = values["ocr-executable"];
  const dataDir = values["ocr-data"];
  const language = values["ocr-language"];
  if (!values.ocr && (executable !== undefined || dataDir !== undefined || language !== undefined)) {
    throw new Error("OCR options require --ocr.");
  }
  let ocr;
  if (values.ocr) {
    if (!executable || !dataDir) {
      throw new Error("--ocr requires --ocr-executable and --ocr-data with absolute local paths.");
    }
    ocr = await createLocalOcr({ executable, dataDir, language: language ?? "eng" });
  }
  const closing = new AbortController();
  const server = createServer(roots, { ocr, shutdownSignal: closing.signal });
  const shutdown = async (): Promise<void> => {
    closing.abort();
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("close", shutdown);
  await server.connect(new StdioServerTransport());
  console.error(`${NAME} ${VERSION} ready, roots: ${roots.join(", ")}`);
}

main().catch((err: unknown) => {
  console.error(`${NAME}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
