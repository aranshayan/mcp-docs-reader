# mcp-docs-reader

[![CI](https://github.com/aranshayan/mcp-docs-reader/actions/workflows/ci.yml/badge.svg)](https://github.com/aranshayan/mcp-docs-reader/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@aranshayan/mcp-docs-reader)](https://www.npmjs.com/package/@aranshayan/mcp-docs-reader)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

An [MCP](https://modelcontextprotocol.io) server that lets Claude **read your PDFs, Word documents, spreadsheets and CSVs** as clean text, Markdown and tables.

- **PDF** — text per page, page ranges (`"1-3,5"`), title metadata.
- **Word (.docx)** — Markdown with headings, lists, bold, tables and links, or plain text.
- **Excel (.xlsx) / CSV / TSV** — sheet listing, header + rows with paging, cached formula results, ISO dates, automatic CSV delimiter detection.
- **Sandboxed.** Only folders passed with `--root` are readable; symlinks are resolved first, so a link pointing outside is refused. 25 MB file limit. Read-only.
- Text extraction is pure JavaScript. Document processing is offline. Node.js 22+. Tested in CI on Linux, macOS and Windows with Node 22 and 24.

## Quick start

```json
{
  "mcpServers": {
    "docs": { "command": "npx", "args": ["-y", "@aranshayan/mcp-docs-reader", "--root", "/path/to/Documents"] }
  }
}
```

Claude Code: `claude mcp add docs -- npx -y @aranshayan/mcp-docs-reader --root "$HOME/Documents"`. Multiple `--root` flags (or `MCP_DOCS_ROOTS`) are allowed; the default is the current directory.

## Tools

| Tool | Description |
| --- | --- |
| `list_documents` | PDF/DOCX/XLSX/CSV/MD/TXT files in a folder (optionally recursive). |
| `read_pdf` | Text by page; `pages`, `max_chars`. |
| `read_docx` | Markdown or text; paginated with `start_index`. |
| `read_spreadsheet` | `.xlsx` (with `sheet`) or `.csv`/`.tsv`; `start_row`, `max_rows` (≤500). |
| `read_text` | `.md` / `.txt`, paginated. |

All tools are `readOnlyHint`. Document contents are untrusted: a document can contain text that tries to instruct the model.

## Limits

- Default PDF extraction does not recognize scanned images. The optional OCR fallback is described below.
- Images in Word documents are dropped; charts and pivot tables are not interpreted.
- Legacy `.doc` / `.xls` are not supported.
- `exceljs` depends on `uuid` 8.x, which has a moderate advisory about a `buf` argument that exceljs does not use. Consumers cannot override this from a dependency; it is not reachable here.

## Optional OCR for scanned PDFs

Keep the default text-only behavior by omitting `--ocr`. To opt in, provide a trusted local Tesseract executable and a directory containing the language data:

```sh
mcp-docs-reader --root /path/to/Documents --ocr \
  --ocr-executable /absolute/path/to/tesseract \
  --ocr-data /absolute/path/to/tessdata --ocr-language eng
```

Use absolute local paths for both resources. The default language is `eng`. The server checks for the requested `<language>.traineddata` at startup and does not download it. OCR rendering uses PDF.js's optional native canvas package on supported platforms. The default text extraction requires no OCR executable.

When enabled, `read_pdf` attempts OCR only on selected pages with no non-whitespace embedded text. Sparse embedded text takes precedence over OCR. The response identifies each page's `source` as `text` or `ocr` and lists pages on which OCR found no text. Scan quality, language and the raster size affect recognition. Rendering a page for OCR fails when the render encounters a source image exceeding 32,000,000 pixels (width × height), even if the page also contains smaller readable images.

The existing 25 MB file, 50 selected page and requested output character limits apply. With OCR enabled, each PDF request has a 30-second time budget, each raster is at most 2,600 pixels on its longest side, and only one page is rendered or recognized at a time per server. The OCR executable uses one OpenMP thread. A cancelled request cancels rendering and terminates its OCR process. Tesseract receives the selected page image via stdin and returns text on stdout.

## Tests

`npm test` generates real PDF, DOCX and XLSX fixtures and checks every tool, path traversal, absolute paths, symlink escape, wrong file types, corrupt files, and the built CLI over stdio.

## License

[MIT](LICENSE)
