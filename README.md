# blackboard-course-sync

CLI extractor and interactive multi-course TUI with auditable reporting for **Blackboard Learn Ultra** courses (verified against UPC `aulavirtual.upc.edu.pe`).

Downloads all accessible hosted course materials (`/bbcswebdav/...`) into isolated per-course attempt folders, preserves external links as `.url` shortcuts, and generates `_export_report.json` + `_export_report.md` classifying 100% of detected items (`descargados`, `links_externos`, `omitidos`, `fallidos`).

## Preview

![Interactive multi-course TUI demo](docs/assets/demo.gif)

<details>
<summary>Static screenshots (real UPC 3-course export)</summary>

![Interactive multi-course TUI in progress](docs/assets/tui-progress.png)

![Export summary with 100% M-01 audit coverage](docs/assets/tui-summary.png)

</details>

During downloads, the interactive wizard and terminal CLI show a per-file progress bar when the size is known. For compressed responses or missing lengths, only the received byte count is shown during transfer. The wizard keeps the course counters above the three most recent files and lists all completed bars when the course finishes. Redirected CLI output stays unchanged.

## Requirements

- [mise](https://mise.jdx.dev/) (pins `node 26.15.1` LTS and `pnpm 12.30.1` via `mise.toml`), or Node.js `>= 26.0.0` + `pnpm`
- Active browser session in Blackboard Learn Ultra
- Optional clipboard utility for one-Enter TUI input (`wl-clipboard` / `wl-paste` on Wayland, `xclip` or `xsel` on X11, `pbpaste` on macOS, or `powershell.exe` / `pwsh.exe` on Windows); local file input always works as fallback without installing extra packages

## Setup

```bash
git clone https://github.com/AmirbarrabajaLeon/blackboard-course-sync.git
cd blackboard-course-sync
mise trust && mise install
mise exec -- pnpm install

# Optional: install `bb-sync` globally via pnpm link
mise exec -- pnpm link --global
```

Node 26 executes `.ts` files directly via native type stripping — no build step is required.

## Quick Usage

### Interactive Multi-Course TUI (Recommended)

1. Open any authenticated tab of Blackboard Learn Ultra, open **DevTools → Network**, right-click any request to `aulavirtual.upc.edu.pe` and choose **Copy as cURL (bash / POSIX)** *(on Windows DevTools, pick **bash** in Chrome/Edge or **POSIX** in Firefox rather than `cmd`/`Windows`)*.
2. Run:

```bash
bb-sync
# Or without linking globally:
mise exec -- node src/cli.ts
```

The wizard reads your `Copy as cURL` directly from the clipboard **in RAM** (never writes cookies to disk or prints them), fetches your enrolled courses via `GET /learn/api/v1/users/me/memberships`, lets you check one or multiple courses, and downloads them sequentially with per-course status indicators. Press `Ctrl+C` at any prompt to cancel cleanly.

### Non-Interactive CLI Mode (Scripts / Automation)

```bash
# From a temporary file (keeps cookies out of shell history)
wl-paste > /tmp/bb.curl
bb-sync --curl /tmp/bb.curl --out /tmp/bb-export

# Or directly from clipboard via stdin
wl-paste | bb-sync --curl - --out /tmp/bb-export
```

If invoked outside an interactive TTY without required flags, `bb-sync` exits immediately with status `1` instead of hanging for input.

Clean up any temporary cURL file when finished:

```bash
rm -f /tmp/bb.curl
```

## CLI Options

| Flag | Required | Default | Description |
| :--- | :-: | :-: | :--- |
| `-i, --interactive` | No | `false` | Launch the interactive multi-course TUI wizard (requires TTY) |
| `--curl <path \| ->` | Non-TTY | — | Path to a `Copy as cURL` file, or `-` to read from `stdin` |
| `--out <dir>` | Non-TTY | `<tmpdir>/bb-export` *(TUI)* | Parent output directory (`~` and quoted paths supported) where `<Course>/attempt_YYYYMMDD_HHmmss/` is created |
| `--course-id <_XXXXX_1>` | No | *(from URL)* | Internal Blackboard course ID override for non-interactive single-course runs |
| `--max-mb <number>` | No | `200` | Maximum individual downloaded file size in MB (oversized files go to `omitidos`) |
| `--timeout-ms <ms>` | No | `30000` | Per-request HTTP timeout in milliseconds |
| `--keep-repeated-images` | No | `false` | Keep repeated image copies in every folder (disables SHA-256 consolidation into `_repeated_images/`) |
| `-h, --help` | No | `false` | Show CLI usage help |

### Exit Codes

- `0`: Completed and audit reports written (individual item omissions/failures do not abort the run), or cancelled cleanly via `Ctrl+C`.
- `1`: Invalid CLI arguments, missing flags in non-TTY, invalid cURL input, fatal authentication failure (`HTTP 401/403` — partial reports are still written), or unexpected course error.

## Output Structure

Both interactive and non-interactive modes write into isolated per-course attempt directories (`<out>/<Course Name>/attempt_YYYYMMDD_HHmmss/`):

```text
<out>/
└── Arquitecturas De Software Emergentes - Presencial/
    └── attempt_20261222_210500/
        ├── _export_report.json
        ├── _export_report.md
        ├── _repeated_images/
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
mise exec -- pnpm audit --prod    # supply-chain vulnerability check
```

## Scope & Known Limitations

- Uses Blackboard Learn Ultra's internal `/learn/api/v1` and `/bbcswebdav/` endpoints (verified across 5 UPC courses on `aulavirtual.upc.edu.pe`, including `users/me/memberships` for course discovery).
- Downloads both embedded Ultra document assets (`resource/x-bb-document`) and standalone uploaded course files (`resource/x-bb-file`).
- Does not automate SSO/MFA login, read browser cookie stores, or bypass preview-only / restricted file permissions (`HTTP 403` files are logged in `omitidos`).
- Assessments (`resource/x-bb-asmt-test-link`), LTI tools (`resource/x-bb-bltiplacement-*`, `resource/x-bb-blti-link`), interactive journals (`resource/x-bb-journallink`), and text-only pages are recorded in `omitidos` without failing the run.
- External websites are saved as `.url` (`[InternetShortcut]`) references rather than scraped.
- Incremental sync (`BACK-02`) and parallel multi-course downloads are intentionally out of scope for `v1.0.0` (courses run sequentially to avoid session throttling).

## License

MIT — see [LICENSE](LICENSE).
