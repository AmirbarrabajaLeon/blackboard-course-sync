# blackboard-course-sync

Minimal TypeScript CLI extractor with auditable reporting for **Blackboard Learn Ultra** courses (verified against UPC `aulavirtual.upc.edu.pe`).

Downloads all accessible hosted course materials (`/bbcswebdav/...`) into an isolated per-run attempt folder, preserves external links as `.url` shortcuts, and generates `_export_report.json` + `_export_report.md` classifying 100% of detected items (`descargados`, `links_externos`, `omitidos`, `fallidos`).

## Requirements

- [mise](https://mise.jdx.dev/) (pins `node 26.15.1` LTS and `pnpm 12.30.1` via `mise.toml`), or Node.js `>= 26.0.0` + `pnpm`
- Active browser session in Blackboard Learn Ultra

## Setup

```bash
git clone https://github.com/AmirbarrabajaLeon/blackboard-course-sync.git
cd blackboard-course-sync
mise trust && mise install
mise exec -- pnpm install
```

Node 26 executes `.ts` files directly via native type stripping — no build step is required.

## Quick Usage (1 Minute)

1. Open your course in Blackboard Learn Ultra and open **DevTools → Network**.
2. Right-click any request to your Blackboard host whose URL includes `/learn/api/v1/courses/_XXXXX_1/...` or `/ultra/courses/_XXXXX_1/outline` and choose **Copy as cURL**.
3. Save it to a temporary file outside the repository (or pipe via `stdin`) and run:

```bash
# Option A: temporary file (recommended; keeps cookies out of shell history)
wl-paste > /tmp/bb.curl
mise exec -- node src/cli.ts --curl /tmp/bb.curl --out /tmp/bb-export

# Option B: directly from clipboard via stdin
wl-paste | mise exec -- node src/cli.ts --curl - --out /tmp/bb-export
```

Clean up the temporary cURL file when finished:

```bash
rm -f /tmp/bb.curl
```

## CLI Options

| Flag | Required | Default | Description |
| :--- | :-: | :-: | :--- |
| `--curl <path \| ->` | Yes | — | Path to a `Copy as cURL` file, or `-` to read from `stdin` |
| `--out <dir>` | Yes | — | Parent output directory where `attempt_YYYYMMDD_HHmmss/` is created |
| `--course-id <_XXXXX_1>` | No | *(from URL)* | Internal Blackboard course ID override if absent from the copied URL |
| `--max-mb <number>` | No | `200` | Maximum individual downloaded file size in MB (oversized files go to `omitidos`) |
| `--timeout-ms <ms>` | No | `30000` | Per-request HTTP timeout in milliseconds |
| `--keep-repeated-images` | No | `false` | Keep repeated image copies in every folder (disables SHA-256 consolidation into `_repeated_images/`) |
| `-h, --help` | No | `false` | Show CLI usage help |

### Exit Codes

- `0`: Crawl completed and audit reports written (individual item omissions/failures do not abort the run).
- `1`: Invalid CLI arguments, invalid cURL input, or fatal authentication failure (`HTTP 401/403` on the course API — partial reports are still written).

## Output Structure

Each run writes exclusively into a new isolated directory (`<out>/attempt_YYYYMMDD_HHmmss/`):

```text
<out>/attempt_20261219_144634/
├── _export_report.json
├── _export_report.md
├── 00_E-Sílabo 2620.url
└── 01_Información general/
    ├── 00_E-Sílabo.url
    └── 04_Final Project/
        └── 00_Trabajo Final - Project Statement/
            └── Trabajo Final - Project Statement.docx
```

- **Audit reports:** Every detected node/resource is classified into exactly one category (`descargados`, `links_externos`, `omitidos`, `fallidos`).
- **Lazy folders:** Text-only Ultra pages do not create empty directories on disk; they are recorded in `omitidos` (`text_only_deferred_mvp`).
- **Repeated image consolidation:** Small byte-identical images (`≤ 512 KB`, SHA-256) repeated `≥ 3` times across a course (e.g., template banners/icons) are consolidated into a single preserved copy under `_repeated_images/`, pruning empty folders and tracing duplicates in `omitidos`. Documents (`.pdf`, `.docx`, etc.) are never deduplicated. Disable with `--keep-repeated-images`.
- **Clean external shortcuts:** YouTube `/embed/<ID>` links are normalized to `https://www.youtube.com/watch?v=<ID>`, and untitled external links derive descriptive `.url` names from their host/path instead of generic page titles.
- **Atomic streaming:** Downloads stream to temporary `.part` files with byte-limit enforcement and are renamed only after succeeding with `> 0 bytes`.
- **Secret redaction:** Session cookies, XSRF tokens, and AWS S3 pre-signed URL parameters are never written to reports or console output.

## Verification & Development

```bash
mise exec -- pnpm run typecheck   # tsc --noEmit
mise exec -- pnpm test            # offline node --test suite (no network required)
```

## Scope & Known Limitations

- Uses Blackboard Learn Ultra's internal `/learn/api/v1` and `/bbcswebdav/` endpoints (verified across 5 UPC courses on `aulavirtual.upc.edu.pe`).
- Downloads both embedded Ultra document assets (`resource/x-bb-document`) and standalone uploaded course files (`resource/x-bb-file`).
- Does not automate SSO/MFA login or bypass preview-only / restricted file permissions (`HTTP 403` files are logged in `omitidos`).
- Assessments (`resource/x-bb-asmt-test-link`), LTI tools (`resource/x-bb-bltiplacement-*`, `resource/x-bb-blti-link`), interactive journals (`resource/x-bb-journallink`), and text-only pages are recorded in `omitidos` without failing the run.
- External websites are saved as `.url` (`[InternetShortcut]`) references rather than scraped.
