# extraction-host

This directory holds the document extraction code: the off-platform GPU host and the Azure Container Apps job. Both convert a document to markdown and post it back to DEMI. The host is vendored, not deployed: nothing in this repository installs or updates it.

Both callers post to the same route:

```
POST /api/documents/:id/chunks     { markdown }  |  { error }
```

The header is `X-Api-Key`. The API chunks the markdown and copies `read[]` from the live document, so neither caller can widen a document's visibility.

## What is here

| File | What it holds |
|---|---|
| `extract_core.py` | Routing, conversion, provenance, download and chunk posting. The host and the job both import it, so they produce the same markdown. |
| `worker.py` | The host's extraction run: snapshots the work list, converts on threads, writes `out/<id>.md` |
| `ingest.py` | The host's second phase: posts the finished markdown from `out/` to the API |
| `job.py` | One job execution: one message off the `extract` queue, one document, posted directly |
| `Dockerfile`, `requirements-job.txt` | The CPU job image. Models are fetched at build time. `docling` and `rapidocr` are pinned to the host's versions and move together. |
| `test_poolfix.py`, `test_job.py`, `test_ingest.py` | Regression checks for the process pool, the job's message outcomes and ingest's retry limit |
| `parity_check.py`, `fixtures/` | Converts a digital PDF, a scan, the scan's first page as a PNG and a `.docx` through the host's threads and through the job. It compares the markdown byte for byte and fails on placeholder-only output. |
| `systemd/` | The three host units as deployed: `gpu-extractor`, `gpu-ingest`, `doc-ocr-service` |

Secrets, run state and extracted output are **not** here, and `.gitignore` enforces that rather than relying on care at commit time. In particular `gpu-extractor.env` holds a live `DEMI_ADMIN_KEY`.

That file is also **a second authoritative copy of DEMI's `ADMIN_API_KEY`**. Treat it as a backup, not just as this host's config. If you rotate the key, change it here *and* in the `demi-app-secrets` OpenShift secret in `6cdc9e-test`.

## The job

DEMI queues `{documentId, projectId, reason, enqueuedAt}` on the `extract` queue. Each job execution takes one message and handles it as follows.

| Case | What the job does with the message | What it posts |
|---|---|---|
| Row extracted, deleted, an `UPDATE` image, or gone | Deletes it | Nothing |
| Source file answers 404 | Deletes it; the next catch-up run of `src/scripts/extraction-backlog.js` at least 7 days later queues the row again | Nothing |
| Unsupported format, failed download or failed conversion | Deletes it | `{error}`, which is permanent |
| Converted | Deletes it | `{markdown, extraction}`, NDJSON at 4 MB or more |
| Runner fault (broken pool, out of memory, an OCR engine that fails to import) | Leaves it to reappear after the visibility timeout | Nothing |
| Still running when `EXTRACTION_BUDGET_SECONDS` runs out | Deletes it, logs `[extraction] over budget` and `settled <id>: over-budget`, and exits 0 | `{error}` starting `extraction stopped: over the time budget` |
| API answers 200 with `recordedError: true` | Deletes it and logs a warning; the outcome is `failed` | Already posted |
| Third dequeue, or a body without `documentId` | Moves it to `extract-poison` and logs `[extraction] poison` | Nothing |

Settings:

| Variable | Value |
|---|---|
| `DEMI_API` | The Function host's `/api` base, called directly because a large chunk post outlives the APIM timeout |
| `DEMI_ADMIN_KEY` | The `extraction-job` registry key, from vault secret `extraction-job-api-key`. Same name as on the host. |
| `EXTRACTION_QUEUE_ACCOUNT` | Storage account holding the queues |
| `EXTRACTION_QUEUE` | Queue name, default `extract` |
| `EXTRACTION_POISON_QUEUE` | Poison queue name, default `<EXTRACTION_QUEUE>-poison` |
| `EXTRACTION_VISIBILITY_SECONDS` | Visibility timeout of a received message, default 7800; keep it above the replica timeout |
| `EXTRACTION_BUDGET_SECONDS` | Seconds from the start of an execution before the job stops the document, default 6000; keep it below the replica timeout with room for one chunk post |
| `OCR_NUM_THREADS` | `num_threads` of docling's PDF pipeline, default 8 when unset or empty |
| `AZURE_CLIENT_ID` | Client id of the job's managed identity, used for the queues |
| `APPLICATIONINSIGHTS_CONNECTION_STRING` | Sends the job's logs to App Insights, where the poison alert reads `AppTraces` |
| `OCR_DEVICE` | `cpu` in the image, `cuda` on the host (default). It is named in the provenance engine string. |

The other tuning variables (`MAX_FILE_MB`, `OCR_BATCH_PAGES`, the router and tiling thresholds) live in `extract_core.py` and mean the same on both.

## OCR engine

`build_converter` names RapidOCR with the torch backend for PDFs and images. When no engine imports, docling's automatic picker logs "No OCR engine found" and converts without OCR. A named engine that fails to import raises `ImportError` instead, and the job treats that as a runner fault.

The image build converts `fixtures/scan.pdf` and `fixtures/scan.png` and fails when either gives fewer real characters than the floor in the `Dockerfile`. Dependabot ignores `docling` and `rapidocr`; a person moves both, and the build checks the pair.

## Page markers

Each document is posted as one markdown string. Consecutive pages are separated by a form feed (`\f`), never one at the start or the end. A page that converted to nothing still gets its marker, so the page count stays right.

The API's chunker splits on the marker and stamps each chunk with its page. That turns `pageNumber` into a page a reader can quote.

Both routes emit it. The text route joins pypdfium2's per-page list. The OCR route asks docling for one page at a time with `export_to_markdown(page_no=...)`, which returns an empty string for an empty page.

Page batches are converted separately, and their page lists concatenate in order. The marker carries no newlines around it on purpose. The NDJSON route splits on blank lines and drops whitespace-only blocks, so a marker on its own line would be lost.

## Checks

```bash
python3 worker.py --selfcheck                          # prints "selfcheck ok"; no network, GPU or docling
WORK_DIR=<scratch dir> python3 test_poolfix.py         # needs requests, Pillow and pypdfium2, not docling
pytest extraction-host/                                # test_job.py and test_ingest.py, API and queue faked
OCR_DEVICE=cpu python3 parity_check.py                 # needs docling and pytest; prints "parity ok"
```

`--selfcheck` covers `decide()`, the text-versus-OCR routing rule, and the work-list filter. It does not run `test_poolfix.py`. `yarn test:py` and the pull request check run every line above except `parity_check.py`.

## Keeping it in step

The host has no automation. If the host changes, copy the file back into this directory in the same commit as the reasoning, so this directory does not become another stale copy.
