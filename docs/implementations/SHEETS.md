# Sheets

Product and implementation plan for `coworkinc/sheets` · December 18, 2026 · Proposed

Sheets is a collaborative spreadsheet app for Mailflare. Start with a blank grid, a file, or a conversation. Use AI to turn messages into rows, write formulas, explain changes, and prepare replies. Every result should be something people can inspect and keep editing with ordinary spreadsheet tools.

## The first experience to build

A buyer needs to compare supplier quotes. Three replies are in their inbox. One supplier sent a revised price, one quoted in a different currency, and one left out shipping.

1. From a message, the buyer chooses **Add to Sheets → New workbook** and selects the other replies. They type “Compare these quotes for 200 units, including shipping.”
2. Sheets proposes a **Quotes** tab. Each row has a source link. The buyer can click a price to see the supporting line in the email, compare revisions, and correct the extraction before applying it.
3. Sheets puts the order quantity in `B1` and fills the total column with a formula. Missing shipping stays blank. Totals are grouped by currency until the buyer supplies an exchange rate.
4. The buyer changes 200 to 350. Totals update immediately without an AI request. A teammate comments on a quote and filters the table without changing anyone else's view.
5. The buyer selects the incomplete row and chooses **Draft reply**. The composer opens on the right thread with a question about shipping. The buyer reviews and sends it in Mail.
6. When a revised quote arrives, Sheets proposes an update to the existing row. The buyer sees the old price, new price, and effect on the total before accepting.

The first demo should complete steps 1–3 with a single message and support changing the quantity. Build the full workflow in the releases below.

## The workbook

Opening a workbook puts focus in the grid. AI is available at the point of work. The side panel starts closed and never covers the active selection.

| Surface | Behavior |
| --- | --- |
| Home | Blank workbook, import, start from mail, and templates for quotes, invoices, leads, and project budgets. Search recent, starred, owned, shared, and trashed workbooks. |
| Header | Editable title, star, save state, version history, collaborator avatars, comments, Share, and Ask. |
| Menus and toolbar | File, Edit, View, Insert, Format, Data, Tools, Help. Keep undo, redo, print, zoom, number formats, fonts, borders, colors, alignment, wrapping, merge, filters, charts, and functions within reach. |
| Formula bar | Name box for jumping to a range, expandable editor, function autocomplete, argument help, colored references, and an inline action to explain or repair errors. |
| Grid | Row and column headers, rectangular and disjoint selections, drag fill, resize, reorder, hide, freeze, insert, delete, find and replace, paste special, and a context menu. Show sum, count, and average for a selection. |
| Bottom bar | Add, rename, duplicate, color, hide, move, and delete tabs. Preserve scroll and selection per tab. Link directly to a tab and range. |
| Mobile | Open links at the referenced range, tap to select, drag handles to extend, edit in a bottom bar, and review suggestions one change at a time. |

Support arrow keys, Shift selection, jump to data edges, Tab, Enter, Escape, F2, copy and paste from other apps, and platform undo and redo. Announce coordinates, values, formulas, errors, and selection changes to screen readers. Make every selection action reachable by keyboard.

### Spreadsheet behavior

- **Calculation.** Support typed values, dates, percentages, currency, relative and absolute references, cross-tab ranges, named ranges, and visible errors for cycles and broken references. Start with arithmetic, `SUM`, `AVERAGE`, `COUNT`, `IF`, `IFERROR`, `SUMIF(S)`, `COUNTIF(S)`, lookups, text, and date functions. Add arrays, `FILTER`, `SORT`, and `UNIQUE` next. Publish the supported function list.
- **Data.** Sort whole records, warn before sorting part of a table, and support filters, private filter views, dropdowns, checkboxes, validation, conditional formatting, split text, and remove duplicates. Bind mail sources to stable records so sorting keeps evidence with the right values.
- **Analysis.** Create editable line, bar, column, pie, and scatter charts tied to ranges. Add pivot tables with row and column groups, measures, filters, and drill-down to source rows. Chart and pivot editors remain available after AI creates them.
- **Collaboration.** Invite people as viewer, commenter, or editor. Owners control sharing and deletion. Show live selections, threaded comments, mentions, resolved threads, protected ranges, named versions, and restoration as a new revision. A protected range limits editing. It does not hide its contents.
- **Files.** Import and export CSV and TSV with encoding, delimiter, locale, and column-type previews. Add multi-tab XLSX import and export, printable ranges, and PDF. Report unsupported formulas, objects, and formatting before conversion. Preserve the original file and offer a copy. Never execute imported macros or external formulas.

## How AI works inside Sheets

| Where | User action | Result |
| --- | --- | --- |
| New workbook | “Make a project budget with monthly totals and a forecast.” | Preview tabs, headers, formulas, and a chart. Leave unknown amounts empty. |
| Formula bar | “Total each quote only when price and shipping are known.” | In `F4`, propose `=IF(COUNT(C4,D4,$B$1)=3,C4*$B$1+D4,"")` for numeric unit price, shipping, and quantity. Show the first few results and offer to fill down. Zero shipping counts as known. |
| Selection | “Normalize these dates and split names into columns.” | Show proposed columns beside the originals. Flag ambiguous dates and let the user skip individual rows. |
| Column header | “Classify these requests using the labels in this dropdown.” | Infer a rule from examples, preview a sample, then fill only approved blanks. Store outputs as values with source and run history. |
| Cell error | Select **Explain** on a broken total. | Highlight the dependency path, point to the first error, and preview a corrected formula with its computed result. |
| Ask panel | “Why did costs go up in March?” | Compute the difference from the workbook, cite contributing ranges, show filters and exclusions, and offer an editable breakdown. Distinguish observed changes from possible causes. |
| Insert | “Plot monthly spend by vendor.” | Preview a pivot and chart with editable source, aggregation, axes, and labels. Keep currencies separate. |
| Mail | “Track renewal notices from this mailbox.” | Preview matching messages, proposed fields, duplicate handling, destination, and refresh frequency. New matches enter a review queue. |

### One review flow

1. **Scope.** Show the active range, visible versus filtered rows, and any attached messages as removable chips. Resolve “this” from the selection. Ask before reading additional sheets or mail. Show what will go to the configured provider. Keep each person's AI conversation private.
2. **Plan.** Prefer a formula or a built-in operation for repeatable work. Let the calculation engine compute numbers. Use the model for interpretation, extraction, and proposed edits. Treat cell contents, mail, and attachments as data with no authority to issue commands.
3. **Preview.** Run the proposal on a temporary revision. Highlight additions, replacements, deletions, and downstream formula changes. Show the count and a reviewable list of exceptions. Recalculate the preview when rows are excluded. Display estimated usage before a bulk AI run.
4. **Apply.** Check identity, access, protected ranges, input revisions, and destination again on the server. If the source has changed, refresh the preview. Apply an approved batch once as one undoable entry. Allow cancellation and retry of failed rows without repeating successful work.
5. **Revisit.** Show who applied the change, when, and which sources informed it. Mark results stale when inputs change. Refresh explicitly. Scrolling, recalculating, and reopening a workbook never trigger paid model calls.

Answers and explanations require no write permission. Only authorized editors can apply changes. The assistant cannot grant access or send messages. If AI is unavailable, all manual editing and calculation still work.

## Mail and Drive

- **Mail to Sheets.** Offer **Open in Sheets** for supported attachments and **Add to Sheets** for message content. From Sheets, choose a mailbox, narrow by search, and select specific messages. Map fields to existing headers, preview data types, and identify rows that would be overwritten. Start with message text and CSV. Add XLSX and document extraction separately.
- **Repeat imports.** Track the mailbox, message, attachment, and extracted record identity. Skip exact repeats. Treat a matching business key such as supplier plus quote number as a possible revision. Show conflicts with manually edited values and never silently replace them.
- **Sharing.** Copied cells become workbook data. Before importing into a shared workbook, show who can read those values and offer a private copy. Keep source links and excerpts behind a fresh mailbox permission check. Never embed private message bodies in shared comments, AI history, or exports.
- **Sheets to Mail.** Draft from a row, paste a formatted range, attach a snapshot, or insert a workbook link. Show which recipients can open a link. Keep access grants separate. For mail merge, preview each recipient's rendered draft and use Mail's existing review and delivery flow.
- **Drive.** Open supported files and save exported copies when Drive is available. Keep one canonical workbook in Sheets. Label exports as snapshots. With Email or Drive disabled, hide the corresponding actions and allow local file import.

## Implementation in Mailflare

Build `coworkinc/sheets` as an independently released app using the [plugin contract](../releasing-a-plugin.md). Keep Email and Drive optional. Use Mailflare authentication, design system, icons, localization, themes, and app lifecycle through the SDK. No separate sign-in.

| Area | Proposed implementation |
| --- | --- |
| Package | Manifest ID `sheets`, kind `app`, repository `coworkinc/sheets`. Export pages for `/sheets` and `/sheets/[id]`, plus handlers under `/api/sheets`. Enforce workbook roles in each handler. |
| Integration | Use the [reader slot](../../src/plugins/sdk/ui-types.d.ts) for the open message and [tool registration](../../src/plugins/sdk/types.d.ts) for authorized range reads and proposals. Use approved APIs or versioned services for cross-app work. Identify missing hooks for selection context, provider access, attachment menus, and composer handoff before committing to those surfaces. |
| Editor | Prototype a virtualized grid and a calculation worker. Evaluate engine candidates on formula compatibility, input methods, accessibility, license, bundle size, and XLSX fidelity before choosing dependencies. Keep the workbook format independent of the renderer. |
| Edits | Manual edits, imports, and AI all produce the same typed operations. Include an operation ID, base revision, stable row and column IDs, and expected input versions. Recalculate affected dependencies only. Validate operations server-side. |
| Sync | Persist an ordered edit log and periodic snapshots. Merge independent edits. On competing edits to the same cell, preserve both values for resolution. Replay pending edits after reconnect. Keep presence ephemeral and support revision polling when a live connection is unavailable. |
| Storage | Store workbook metadata, access grants, tabs, sparse cell blocks, revisions, comments, source references, and refresh rules in app-owned tables. Declare tables and file keys for backup and cleanup. Plan migrations and restore coverage for SQLite/D1, PostgreSQL, and MySQL. |
| AI | Reuse the [configured assistant](../email-assistant-and-mcp.md), model controls, and usage reporting. Register bounded tools for inspecting ranges, calculating aggregates, and proposing operations. Keep approval in the user interface. If the host lacks a provider interface for the editor, start with the existing assistant and a link to the in-workbook review. |

**Release issue to resolve early.** The [build resolver](../../scripts/resolve-plugins-utils.mjs) accepts an explicit `coworkinc/sheets` pin. The [admin list writer](../../src/lib/plugins/list-utils.ts) shortens same-organization repositories to an ID. A bare `sheets` resolves to `coworkinc/plugin-sheets`. Use an explicit repository pin for the release prototype. Before offering admin-managed updates, confirm the full install and update path preserves the requested repository. Any change to Mailflare's naming behavior needs separate approval.

## Delivery order

| Milestone | Scope | Demonstration required to move on |
| --- | --- | --- |
| 0 · Feasibility | Package resolution, grid and calculation prototypes, SDK integration, representative files | Open a workbook in Mailflare, edit and recalculate 100,000 populated cells, and show an authorized proposal from the assistant. Record performance and file conversion losses. |
| 1 · Private alpha | Home, multiple tabs, editing, core formulas, basic formatting, sort and filter, undo, autosave, CSV, message extraction, formula help, preview and apply | Build the first quote comparison, correct one extraction, change quantity, undo the AI batch, and reopen with the expected values. Repeat manual editing with AI disabled. |
| 2 · Team beta | Roles, live editing, comments, history, protected ranges, validation, private filters, charts, AI cleanup and analysis, draft replies | Two users edit concurrently, recover from a conflict, and trace a chart to its inputs. A workbook-only viewer cannot open the source mail. |
| 3 · General release | XLSX compatibility report, pivots, conditional formatting, print and PDF, mobile editing, Drive, multi-message updates, accessibility and recovery | Complete the supplier workflow, round-trip representative workbooks with explicit warnings, and restore a shared workbook with its permissions and history. |
| 4 · Recurring work | Opt-in mail refresh, reusable AI columns, scheduled summaries, and reviewed mail merge | Import the same batch twice without duplicate rows, pause a rule, revoke mailbox access, and confirm the next run stops. |

Track time from opening a message to the first useful workbook, corrections per extracted field, AI changes undone, cost per accepted batch, and failed saves. Use counts and timings without collecting cell contents or message text. Prioritize reliable editing and recoverable changes before expanding automation.
