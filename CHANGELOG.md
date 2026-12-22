# Changelog

## Unreleased

- `read_spreadsheet` no longer drops `.xlsx` columns that follow an empty column.
- `read_pdf` reports `truncated` when a document has more pages than one call returns, and its description states the real default (50).

## 0.1.1

- Published from GitHub Actions with npm trusted publishing, so the package now carries a provenance statement linking it to this repository and commit. No code changes.

## 0.1.0

Initial release: list_documents, read_pdf, read_docx, read_spreadsheet, read_text.
