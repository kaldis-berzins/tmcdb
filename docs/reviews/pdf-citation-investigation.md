# PDF documents and passage citations: investigation

Investigated 2 December 2026 against the configured database, repository, saved EUIPO exports, and a small live download sample. Database access used `BEGIN READ ONLY`. No application code, schema, or decision data was changed.

This covers the **existing collection**, not every EUIPO decision or every external authority mentioned by the collection.

## Recommendation

Add a document and passage layer alongside the current decision database. Archive the downloaded files, retain page-level text and text coordinates, and attach citations to stable passage IDs. Keep text snippets as previews and as input to the agent; make the PDF the inspectable source behind them.

Use official PDFs where available. Where the source is Word or HTML, preserve that original and produce a clearly labelled PDF rendering. An official PDF for every existing record is not yet established as achievable. A PDF representation of each obtainable decision is a more practical target, with explicit exceptions for failed acquisition or validation.

Start with page links, then add passage highlighting. The existing SvelteKit/Postgres architecture can support this without replacing the search system or introducing a vector database.

## Measured inventory

| Measure | Count |
| --- | ---: |
| Decision records | 2,541 |
| Distinct case-number strings | 2,449 |
| Records with nonblank text | 2,540 |
| Records with a source text URL | 2,541 |
| Distinct source text URLs | 2,540 |
| URLs indicating PDF | 1,510 |
| URLs ending in `.doc` | 1,030 |
| HTML source URL | 1 |
| Stored citation rows | 67,042 |
| Citation rows without a resolved target decision | 44,082 |
| Factor findings | 19,172 |
| Factor findings with nonblank evidence | 19,145 |

URL formats are inventory hints, **not verified MIME types**. Both sampled `.doc` files were actually DOCX ZIP containers.

| Institution | PDF URLs | Word URLs | HTML URLs | Total |
| --- | ---: | ---: | ---: | ---: |
| Cancellation Division | 755 | 976 | 0 | 1,731 |
| Boards of Appeal | 538 | 43 | 0 | 581 |
| General Court | 183 | 10 | 0 | 193 |
| Court of Justice | 34 | 1 | 1 | 36 |

There are 2,510 EUIPO-hosted source URLs and 31 EUR-Lex-hosted URLs. The selected documents are English for 2,366 records; 175 use other languages. URL metadata marks 503 as machine translations, 89 as human translations, 1,918 as `NA`, and 31 have no EUIPO translation marker. These are metadata categories, not an independent authenticity assessment.

Saved exports contain matching entries and language alternatives for 2,510 records. Of the 1,030 records currently pointing to Word, only **3** have a PDF alternative in the same selected language in those exports. **774** have a PDF in at least one language. Switching to any available PDF would therefore often change the language/version underlying the existing evidence. Other repositories may offer more alternatives; these counts do not establish universal availability.

The corpus contains about 110.7 MB of stored text. Neither the schema nor the application has an archive of document binaries, a page table, or persisted PDF coordinates. Several records can represent documents in the same docket; neither case number nor URL alone is a safe document identity.

## What the sample established

Plain HTTP attempts failed for the EUIPO samples and returned empty HTTP 202 responses for EUR-Lex. The project's Playwright download pattern obtained four PDFs and two Word files. Therefore the backfill should support the existing browser transport, bounded retries, and content validation; a successful HTTP status alone is insufficient.

| Decision | Source tested | Result |
| --- | --- | --- |
| C 68 227 | EUIPO original-language PDF | 28 pages; extraction exactly reproduced stored text |
| R1967/2025-2 | EUIPO English machine-translation PDF | 19 pages; extraction exactly reproduced stored text |
| T-555/24 | EUIPO Italian PDF | 11 pages; extraction exactly reproduced stored text |
| C-529/07 | EUR-Lex English PDF | 19 pages; extraction exactly reproduced stored text |
| C 72 469 | EUIPO `.doc` URL | Actual DOCX; LibreOffice produced a readable three-page PDF; first page visually checked |
| C-528/18 P | EUIPO `.doc` URL | Actual DOCX containing an MHTML `altChunk`; ordinary extraction/conversion failed content checks |
| C-17/24 | PDF counterpart of saved EUR-Lex HTML URL | No PDF downloaded; browser displayed “The requested document does not exist” |

The four PDFs total 77 pages. Using the installed `pdf-parse`, all four reproduced the current `Decision.text` byte-for-byte as JavaScript strings. All **26 sampled stored citation passages** matched exactly one page after Unicode/punctuation/whitespace normalization. These were up to eight citation rows per sampled decision ordered by ID, not a random or exhaustive sample.

For a geometry check, `pdfplumber` found a cited case reference on PDF page 9 of C 68 227 with rectangle `[324.4, 720.0125, 362.175, 731.3975]` on a `595.5 × 842.25` point page, using a top-left origin. The page was rendered and visually checked. This demonstrates that a concrete location can be recovered; it does not validate an application highlight layer at every zoom and rotation.

The 20 sampled factor-evidence strings behaved differently: 10 matched a single page, 2 matched several pages, and 8 did not match a single page under the same normalization. Evidence wrappers and outer quotation marks were removed first. Unmatched evidence may span pages, combine quotations, or paraphrase text; these results alone do not establish that the findings are wrong. They show why “choose the first fuzzy match” would be unreliable.

The currently empty C-528/18 P record is particularly informative. Mammoth returned zero characters and reported an ignored `w:altChunk`. Its embedded `chunk.mht` contained approximately 40,210 characters of judgment text, with the correct case header. A straightforward LibreOffice conversion returned success but produced 83 pages beginning with MIME headers/base64 data. That output must be rejected. An MHTML-aware extraction/rendering path or an alternate publisher document is required. [EUR-Lex identifies the same judgment and ECLI](https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX%3A62018CJ0528); its alternate PDF was not downloaded in this investigation.

C-17/24 needs a separate source lookup or a labelled rendering of the existing HTML. Failure of the tested PDF URL is not proof that no publisher PDF exists elsewhere.

The compact audit results are saved beside this report. Temporary downloads, per-page extraction, conversion outputs, and research scripts are under `/tmp/tmcdb-pdf-investigation/`; those temporary files are not a production archive and may be removed by the system.

## Where the current implementation loses provenance

- [`Decision`](../../prisma/schema.prisma) holds one `text`, `textUrl`, and `textLanguage`. `Citation` holds a reference and snippet. `DecisionFactor` holds free-text evidence. None identify an immutable document version or location.
- [`scripts/import.ts`](../../scripts/import.ts), `downloadDocumentToString`, downloads into Playwright's temporary storage and returns only the extracted string. `pickUrl` chooses English where available, including translations. Existing nonblank text causes the download to be skipped, so simply rerunning today's importer will not create an archive.
- [`scripts/fetch_missing_decision_texts.ts`](../../scripts/fetch_missing_decision_texts.ts) has stronger format sniffing, but can copy sibling text based on case number alone. That is insufficient provenance for attaching a particular PDF: judgment/order/opinion, date, and language must agree.
- [`scripts/populate_citations.ts`](../../scripts/populate_citations.ts) drops parser offsets when creating citation rows. Reprocessing deletes and recreates rows, so an anchor implementation must account for changing citation IDs.
- [`scripts/enrich_manual.ts`](../../scripts/enrich_manual.ts) already asks the model to select passage IDs, but those IDs are temporary array indexes. Only the quoted text survives. This is a useful starting point for persistent passage selection.
- [`scripts/populate_decision_factors.ts`](../../scripts/populate_decision_factors.ts) validates factor IDs/categories and nonempty evidence but does not enforce source passage selection. Older evidence cannot be assumed to be an exact quote.
- [`src/lib/server/citation-search.ts`](../../src/lib/server/citation-search.ts) can return character offsets in `Decision.text`. [`CitationSearchResults.svelte`](../../src/lib/components/CitationSearchResults.svelte) displays those offsets and links to the decision landing page. An offset has no reliable PDF meaning without the corresponding extraction and page map.

The installed `pdf-parse` already returns `pages: [{ num, text }]`; the importers discard this structure. Some stored text even retains its `-- N of M --` separators. Those can assist migration, but should be checked against the archived file rather than treated as permanent provenance.

## Proposed document and evidence model

Use an additive migration. Retain current decision IDs, classifications, relationships, and text while introducing these concepts:

| Concept | Required information |
| --- | --- |
| Document version | Immutable ID; source URL; retrieval time; detected MIME type; language; original/human/machine translation status; SHA-256; byte count; stored-object key; document type and identity validation status |
| Derived document | Link to original bytes; conversion/OCR tool and version; its own hash; explicit `converted` or `ocr` role |
| Decision-document association | Which decision record a document belongs to; preferred display/search version; multiple language/version support |
| Extraction | Document hash plus extractor/version/configuration and normalization rules; immutable text version |
| Page | One-based physical page number; printed page label if present; dimensions/crop/rotation; page text and offsets into the extraction |
| Passage and spans | Stable passage ID; exact source text; one or more page-local ranges; paragraph labels when verifiable; one or more rectangles/quadrilaterals |
| Evidence association | Citation occurrence or factor finding linked to one or more passages; located/ambiguous/unlocated status; method and validation details |

For a first implementation, page/extraction metadata can be combined where convenient; the important invariant is that every location identifies the **exact file and exact extraction**. Deduplicate binary storage by hash, while keeping each source and decision association. Do not merge distinct decisions just because a case number matches.

A passage can cross pages, and a finding can need several passages. A single `pageNumber` on `Citation` would be a useful prototype but too limiting as the final model. Preserve the exact quote plus surrounding context for validation, and define offset units consistently across TypeScript and any Python worker.

Do not conflate three different references:

1. An AI answer cites a supporting passage in decision A.
2. Decision A mentions decision B: the evidence location is in **A's PDF**.
3. Decision A cites paragraph 35 of decision B: linking directly to that paragraph in **B's PDF** requires B's document and a separate target-paragraph map.

The 44,082 unresolved citation rows do not prevent locating the mentions in their source PDFs. They also do not represent 44,082 unique missing judgments. Acquiring every external cited authority would be a separate expansion of scope.

## Ingestion and migration

1. **Inventory and archive.** Enumerate current records independently of `citationsProcessed` and text presence. Reuse saved language alternatives. Fetch resumably with low per-host concurrency and backoff. Save original bytes before extraction, sniff PDF/ZIP/OLE/HTML/MHTML, hash, and validate case identity, date/type, language, and plausible content. Record failures explicitly.
2. **Make a display PDF.** Prefer the matching publisher PDF. Convert Word with a controlled LibreOffice environment and installed fonts; handle embedded HTML/MHTML separately. Preserve the original and conversion metadata. Label converted pagination as belonging to the rendered copy. [LibreOffice documents PDF export through its command-line interface](https://help.libreoffice.org/latest/en-US/text/shared/guide/pdf_params.html?DbPAR=BASIC&System=UNIX).
3. **Extract pages and locations.** Use the existing parser for a page-link pilot. Add text-item geometry through PDF.js or a worker such as `pdfplumber` for highlighting. Keep a map from normalized search text back to source characters/geometry. Detect image-only or low-quality pages and OCR only those that need it. [OCRmyPDF can add a searchable text layer to scans](https://ocrmypdf.readthedocs.io/en/latest/); store OCR output as a derivative rather than silently replacing the source.
4. **Anchor current evidence.** Try exact matching, then reversible normalization. Validate uniqueness and context; support cross-page ranges. Keep ambiguous/unmatched evidence visible. Use deterministic extraction for case-reference occurrences and persist source passages for factor selections. Preserve manual classifications when no supporting passage can yet be located.
5. **Version and reconcile.** Rebuild citation occurrences against the selected extraction while preserving audited target identity rules. Avoid dangling anchors when existing citation reprocessing recreates rows. Switch search text only after validation; never reuse old offsets against changed text. Record the file/extraction version processed instead of relying only on booleans.
6. **Make it continuous.** Route future imports and text retries through the same archive/extraction code. Back up document storage with database metadata; the existing Postgres-only backup procedure would otherwise leave the new dataset incomplete.

Automatic page localization should not require model calls for every document. Use models where evidence needs semantic review, asking for existing passage IDs; validate those IDs server-side. Never ask the model to invent coordinates or page numbers.

## Application changes

Add a same-origin document-serving route and a decision document viewer. Store bytes on a backed-up filesystem volume initially, or object storage if that better fits deployment; keep metadata and passage indexes in Postgres. Support range requests and caching for large PDFs. Fetch remote sources during ingestion, not whenever a user opens a citation.

For page navigation, a PDF.js viewer accepts page parameters such as `#page=9`. The viewer and geometry APIs provide a path to precise overlays. [PDF.js viewer options](https://github.com/mozilla/pdf.js/wiki/Viewer-options) and [page/viewport APIs](https://mozilla.github.io/pdf.js/api/draft/module-pdfjsLib-PDFPageProxy.html) document these capabilities. Exact persistent passage highlights require application-managed anchors; search text alone can select the wrong occurrence.

Expose stable links such as `/decisions/<id>/documents/<document-id>?passage=<passage-id>`. The server resolves the anchor to the correct document version and pages. Display a short label such as “PDF p. 9” and a paragraph number where confidently identified, plus language/translation/conversion status. Distinguish physical page index from printed page labels. Overlay rectangles must transform correctly with zoom, crop, and rotation; do not bake highlight marks into the original file.

Extend `CitationEvidence` and the dedicated citation result UI with those structured links. Also add a passage retrieval tool and structured answer citations for general analytical chat responses, which currently use generic SQL. Updating only the citation-search table would leave factor-based and other answers without PDF-backed citations. The agent should return passage IDs received from tools; the server should generate and validate the link and quote.

## Delivery and effort

These are planning estimates for one developer familiar with the app, not measured implementation times. Publisher availability and manual review are the main uncertainties.

| Stage | Scope | Estimated effort |
| --- | --- | --- |
| Representative pilot | 30–50 decisions across institutions, languages, PDF/Word/HTML, repeated quotes, and page boundaries; archive, page extraction, initial page links | 3–5 working days |
| Corpus backfill and operations | Additive schema, resume/retry/status, conversion fallbacks, identity/content checks, storage/backups, existing-import integration | Another 4–7 days |
| Precise evidence experience | Persistent spans/geometry, viewer highlighting, factor and chat citations, regression checks, migration review | Another 4–8 days |

Allow roughly **2–4 engineering weeks** for a reliable corpus-wide implementation, with exceptional sources and evidence review potentially continuing beyond that. A page-linked pilot is achievable earlier. This estimate does not promise 100% official-PDF availability or that every existing evidence string will receive an automatic anchor.

The four source PDFs were approximately 244–588 KB each (1.62 MB combined). Extrapolating their average to one PDF per record gives about 1 GB, but this small sample is not a storage forecast. Initially reserve several GB for originals, derivatives, and geometry, plus backups; measure actual totals during the pilot. The sample PDFs required no OCR. The whole-corpus OCR rate and model-review costs remain unmeasured.

Acceptance should require every decision to have either a validated archived document or an explicit exception; report publisher PDFs and converted renderings separately. Every clickable anchor must resolve to a hash-identified file and valid page/range, with an auditable quote. Measure unique, ambiguous, and unlocated evidence separately. Test reruns, changed source bytes, duplicated phrases, cross-page passages, languages, scans, and zoom/rotation. Review representative rendered pages, especially converted documents and OCR results. Run the repository's regression tests, `npm run check`, and viewer integration checks when implementing code.

No type check or build was needed for this investigation because only this report and its audit summary were added.
