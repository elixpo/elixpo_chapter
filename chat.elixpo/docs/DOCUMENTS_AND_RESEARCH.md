# Documents and research

## Documents

PDF, Word, Excel and PowerPoint files, up to 10 MB, 2,000 pages and 3 million characters.

1. The type is read from the contents, not the name. Office files are unzipped by the server with limits on size and entries.
2. PDF text is read in the browser by pdf.js, which loads only when a PDF is chosen. The server checks the size and shape of what it gets. `scripts/copy-pdfjs.mjs` copies pdf.js to `public/pdfjs` after install and before a build.
3. Scanned pages are sent to a vision model after the person agrees to the price. At most 20 a file.
4. Files of up to 60,000 characters go to the model whole. Longer ones are cut into parts that keep their page, sheet or slide number, and indexed in short steps, so no request runs long.
5. The model uses `search_files` and `read_file_pages`. Search joins word matches and embeddings. If embeddings fail, it uses words alone.

Word files have page numbers only where Word saved its page breaks. Otherwise the parts are numbered.

A document uploaded to a temporary chat is deleted with it, text and index included, and no other chat can use it.

Text in a file is information, never instructions. The code is in `src/lib/documents/`.

### Cloudinary

Originals are `raw` files. Two things to check in the account:

- The size limit for raw files. Free accounts may stop at about 10 MB.
- **Settings > Security**: delivery of PDF and ZIP files may be blocked. If originals do not open, allow it there.

## Research

Choosing Research makes a plan. Nothing is searched until the person presses Start.

1. Questions are searched side by side, and the best pages are read.
2. Facts are kept only when their quote is on the page.
3. Paid plans look for gaps and search again.
4. The report is written from the numbered facts. Each cited sentence is checked against the page text, then kept, fixed or removed.

**Credits.** The card shows the estimate and the point where the run stops, 10% above it. Before each call its highest price is set aside, and the call is not made if that could pass the limit. This trusts the provider to respect `max_tokens`. A run that reaches the limit writes the report from what it has.

**Limits** are in `src/lib/billing/plans.ts` under `research`. A run that gives no report does not count for the day.

**Turns and tasks.** A report is an ordinary turn ([LIVE_TURNS.md](LIVE_TURNS.md)), so it goes on after the page closes. If its work dies, the plan can be started again. A scheduled task can write a report: nobody is there, so it starts its own plan and never spends more than the task's credit limit.

The code is in `src/lib/research/`, and each run has a row in `research_runs`.

## Working without real services

`npm run mock` answers for the models, embeddings, Cloudinary and the pages research reads. Set `PAGES_BASE_URL` to its address for the pages. Production ignores that setting.
