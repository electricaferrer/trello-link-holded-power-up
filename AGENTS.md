# AGENTS.md — Trello Link Holded Power-Up

> Guidance for **any** AI coding agent working in this repo (Claude, GPT, Gemini, Llama, etc.).
> This is the canonical agent guide; `CLAUDE.md` is a symlink to this file. These instructions
> override default behavior — follow them.

## Project overview

Trello Power-Up that links Trello cards with Eléctrica Ferrer's Holded CRM data (contacts, projects,
sales orders, purchase orders, waybills, invoices, estimates). Internal tool; UI strings are in **Spanish**.

## Development practices (read first)

- **TDD, always.** Develop every feature or bug fix test-first: name the public behavior under test,
  write the **failing test first** when practical, then the smallest change to make it pass, then
  refactor. Use the **`/tdd`** skill when available. Keep `pnpm test` green.
- **UI/UX via `/frontend-design`.** For any new or reshaped interface — layout, typography, visual
  direction, empty/loading/error states — use the **`/frontend-design`** skill. Vanilla CSS, dark-mode
  aware, distinctive but disciplined.
- **Micro-interactions via `/emil-design-eng`.** For animation, transitions, hover/press feedback and
  motion polish, use the **`/emil-design-eng`** skill. Custom easing, keep UI animations < 300ms,
  respect `prefers-reduced-motion`, and do **not** animate frequently-repeated actions (tab switches,
  pagination) — only entrances/loads.
- **Cloudflare/Wrangler via the wrangler/cloudflare skill** for any Workers, Pages, secrets, or deploy
  work. Never pass secrets on the CLI or via `echo` when a file/stdin path exists.
- **Gate before done:** `pnpm test` and `pnpm run build` (`tsc && vite build`) must pass.

## Architecture

Two components:

- **Frontend** (Cloudflare Pages): Vite + TypeScript, no framework. Hosted at `trello-link-holded-power-up.pages.dev`.
- **Worker** (Cloudflare Workers): thin proxy at `holded-proxy.electricaferrer.workers.dev` for the
  Eléctrica Ferrer **internal API**. Holds the `EF_INTERNAL_API_KEY` secret — the frontend never sees it.

The Power-Up runs **entirely on the internal API** (`api.app.electricaferrer.es/internal/v1`). There is
no direct Holded API call and no Cloudflare KV store anywhere.

## Key conventions

- **No frameworks** — vanilla TypeScript, vanilla CSS. Keep it lightweight.
- **Trello Power-Up SDK** loaded via CDN script tag (`https://p.trellocdn.com/power-up.min.js`).
- **Icons**: `card-badges` / `card-back-section` accept a **string URL only**; `board-buttons` accepts a
  `{ dark, light }` object.
- **`public/card-back.html`** has **inline JS** (no Vite processing) to avoid CSP issues in Trello's
  iframe sandbox. Pure logic it mirrors (pills, tag regex) is unit-tested via the `src/` modules; the
  inline copy is covered by the JSDOM DOM tests in `src/card-back-documents.test.ts`.
- **Dark mode**: `@media (prefers-color-scheme: dark)` + Trello design tokens.

## Build & deploy

```bash
# Frontend (Pages)
pnpm run build         # tsc && vite build → dist/
pnpm exec wrangler pages deploy dist --project-name trello-link-holded-power-up --branch main

# Worker
pnpm exec wrangler deploy --config worker/wrangler.toml
```

Note: Cloudflare edge propagation can lag a few seconds after deploy — cache-bust with `?cb=…` when
verifying, and prefer the deployment-specific URL to bypass the root-domain cache.

## Worker secrets and vars

The Worker needs three secrets:

- `EF_INTERNAL_API_KEY`: internal API key (`efk_…`).
- `REPORT_WEBHOOK_TOKEN`: token the Worker sends to the Apps Script report endpoint.
- `ATTACHMENT_URL_SECRET`: random HMAC key that signs the attachment binary URLs.

```bash
echo "efk_..." | pnpm exec wrangler secret put EF_INTERNAL_API_KEY --name holded-proxy
echo "<report-webhook-token>" | pnpm exec wrangler secret put REPORT_WEBHOOK_TOKEN --name holded-proxy
openssl rand -base64 32 | pnpm exec wrangler secret put ATTACHMENT_URL_SECRET --name holded-proxy
```

Must pipe via stdin: non-interactive `wrangler secret put` otherwise sends an empty string. The key
also lives in `.env` as `INTERNAL_APP` (gitignored) for local reference. No KV binding.

`worker/wrangler.toml` `[vars]` holds `TRELLO_POWERUP_ID` (the Power-Up whose JWTs the proxy accepts)
and `ALLOWED_ORIGIN` (the only CORS origin, the Pages site).

## Trello Power-Up capabilities

Registered in `src/connector.ts`:

| Capability | File | Purpose |
|---|---|---|
| `card-badges` | `src/capabilities/card-badges.ts` | Shows linked contact/project on the card front |
| `card-back-section` | `src/capabilities/card-back-section.ts` | Iframe section in the card detail (always rendered) |

Linking is done from the **always-visible "Vincula un cliente/proyecto" placeholders** inside the
card-back section (they open the same search popups). There is intentionally **no `card-buttons`
capability** — the placeholders replaced it.

**Creating a contact** ("+ Crear contacto nuevo" in the search popup) sets the card-private
`holdedCreateContactOpen` flag and closes the popup; the card-back then shows
`create-contact.html?embedded=1` in a frame **inline in the section**, so the card stays usable
(popups close on blur and modals block the card). The embedded form `postMessage`s the created
contact (plus the submit button position) to the card-back, which saves the pending selection and
opens the usual `select-address` popup (which writes the description) anchored on that point —
`t.popup` only reads `clientX`/`clientY` from `mouseEvent`. An "Elegir dirección" button stays as a
fallback if the popup is dismissed.

**Creating a project** ("+ Crear proyecto nuevo" in the project search popup) sets the card-private
`holdedCreateProjectOpen` flag to `{ name: <searched text> }` and closes the popup. The card-back shows
`create-project.html?embedded=1&name=…&contactId=…&contactName=…` in the same inline host (one form at
a time: the newly requested one replaces the other and clears its flag). Name and customer are required;
the customer starts as the card's and is searched with `searchContacts`. The form creates through
`POST /v2/projects` with a `createSubmissionKeyer` key and `postMessage`s `holded:project-created` (project
plus button position). If saving it fails, the card-back answers `holded:project-link-error` and the form
offers «Reintentar», which posts the same project again (no second POST). The card-back saves it as
`holdedPendingProject` (card-private, `src/pending-project.ts`), removes the flag, closes the form and opens `search-project.html?created=1`
anchored there. That popup links it like a list pick (it can write the description) and closes. With no
REST token it shows «Autorizar y vincular», whose click calls `authorize` (Trello blocks it outside a
click). It removes `holdedPendingProject` only after card data and description are saved; a failure
offers «Reintentar» without creating again. While the pending project exists and the card has no
project, the card-back shows «Proyecto creado» with «Vincular a la tarjeta» to reopen that popup; if the
card already has that same project (its description failed), it offers «Completar vínculo» instead.

## Managed description suffix

When linking a contact/project, `syncDescriptionSection` maintains a generated **Cliente y proyecto**
block at the end of the card description. It contains direct customer/project links, a Google Maps
link for the selected full address, and quick actions when both entities are linked. The searchable
`{{ contact: Name }}` / `{{ project: Name }}` tags remain at the end of that block (the tag regex
tolerates braces in the value).

On **unlink**, the whole block is regenerated for the remaining entity or removed when neither
entity remains. User-authored description content is preserved. `SECTION_SIGNATURES` deliberately
recognizes both the corrected `Eléctrica` spelling and the already-deployed `Elèctrica` variant so
existing cards migrate without duplicate generated blocks.

- Synchronization happens in the search popup via `src/trello-api.ts` `updateCardDescription`
  (`ensureAuthorized` → REST PUT).
- **Unlinking runs in a popup** (`src/popups/unlink.html` → `src/unlink.ts` `unlinkField`), NOT inline
  in the card-back. The card-back-section iframe cannot reliably obtain a REST write token, so the
  card-back's ✕ opens the unlink popup (which has a reliable REST context, like the link flow). Opening
  a popup from inside an iframe **requires passing the mouse event** (`t.popup({ …, mouseEvent: e })`).
- `appKey` must be passed to both `TrelloPowerUp.initialize()` and `TrelloPowerUp.iframe()` for REST to work.
- Key files: `src/description-tags.ts` (`syncDescriptionSection` + tag removal),
  `src/unlink.ts` (orchestration), `src/trello-api.ts` (REST write).

## Card storage

Card data via `t.set('card', 'shared', 'holdedData', data)`:

```typescript
interface CardHoldedData {
  contactId?: string;
  contactName?: string;
  addressLabel?: string;
  addressMapQuery?: string;
  projectId?: string;
  projectName?: string;
}
```

## Worker endpoints

Thin proxy to the internal API. Auth: `EF_INTERNAL_API_KEY`. Client: `worker/internal-api.ts`. Every
route is internal-only — no Holded pass-through, no KV cache. Unknown routes → 404.

**Access control** (`worker/auth.ts`):

- Every route except `OPTIONS` and the attachment binary needs `Authorization: Bearer <t.jwt()>`: an RS256
  Trello JWT verified with `https://api.trello.com/1/resource/jwt-public-keys` (`iss: trello`, `exp > now` with
  no clock tolerance, `idPlugin === TRELLO_POWERUP_ID`). Otherwise 401 `UNAUTHORIZED`, before any upstream call.
- The frontend calls the proxy only through `proxyFetch` (`src/proxy-auth.ts`): JWT reused until 60 s before
  its `exp`, one retry with a new JWT after a 401. `card-back.html` mirrors it inline. The embedded
  create-contact and create-project frames have no `t`: the card-back posts the open one
  `{type: 'ef-proxy-jwt', jwt}` (same origin only) on load, on renewal, and always in answer to `ef-proxy-jwt-request` (even with the same JWT), or
  `{type: 'ef-proxy-jwt-error'}` if `t.jwt()` fails. The frame rejects its waiting requests on that error
  or after 10 s, so the submit can be retried.
- The attachment list signs each binary URL with `exp` (15 min) and `sig` (HMAC-SHA256 with
  `ATTACHMENT_URL_SECRET` over type, document, attachment and `exp`), because `<img>`/`<a>` cannot send
  headers. The binary answers 403 `FORBIDDEN` without a valid, unexpired signature. The card-back renews
  the list from 60 s before its earliest `exp`: on a timer, and before opening a URL, «Cargar más» or reopening.
- CORS headers only when `Origin === ALLOWED_ORIGIN`, the 401 included, so the frontend can retry.
- Every internal-API call sends `X-EF-Client: trello-power-up/<package.json version>`.

| Worker route | Internal API call | Use |
|---|---|---|
| `GET /contacts/search?q=` | `GET /contacts?query=` | Contact search (summaries) for the search popup |
| `GET /projects/search?q=` | `GET /projects?query=` | Project search → `{ id, name, contactName, key }` |
| `GET /v2/documents/search?contactId=&projectId=&type=&scope=&page=&cursor=&category=&view=` | `/sales-orders` \| `/waybills` \| `/invoices` \| `/estimates` (+ `/purchase-orders`) | One page of docs for the active card-back tab |
| `GET /v2/documents/:type/:id/attachments` | `GET /:type/:id/attachments` | Lazy attachment metadata with browser-safe proxy URLs |
| `GET /v2/documents/:type/:id/attachments/:attachmentId` | Absolute authenticated `downloadUrl` from the metadata response | Validated binary/image proxy; opaque IDs are preserved exactly; needs the signed `exp`/`sig` from the list, no JWT |
| `GET /v2/contacts/:id` | `GET /contacts/:id` | Contact detail (camelCase `customFields`) for the "Importante" box + address picker |
| `POST /v2/contacts?idempotencyKey=` | `POST /contacts` | Create contact (camelCase payload incl. `defaults`) |
| `POST /v2/projects?idempotencyKey=` | `POST /projects` | Create project: sends only `{ name, contactId }` (400 without them) → `{ id, name, contactName, key }` |
| `POST /v2/contacts/:id/shipping-addresses?idempotencyKey=` | `POST /contacts/:id/shipping-addresses` | Append a shipping address |
| `POST /v2/reports` | Apps Script report endpoint | Generate an economic report; the Worker injects `REPORT_WEBHOOK_TOKEN` |

- The bearer key is **never** returned in any error. Writes forward a per-submit `Idempotency-Key`.
- `type` ∈ `sales-orders` \| `waybills` \| `invoices` \| `estimates`. `scope` ∈ `matched` (sends `projectId`) \| `all`
  (drops it → all of the customer's docs).
- Sales orders, waybills, and invoices page by `page` (`pageSize` fixed 10); estimates page by `cursor`
  (`hasMore` + `nextCursor`). No totals — the UI shows `‹ Página N ›`. Sorted newest-first by issue date.
- Waybill `category=work` returns only `labour`, `mixed`, `extra`, and `unclassified`; it continues through
  up to 40 upstream pages until it can fill the requested UI page, rather than truncating after the 10-page
  relation limit. The UI uses this for **Partes de trabajo**. `view=orders` on `sales-orders` combines orders
  with standalone warehouse movements for **Pedidos**. Only warehouse movements without `sourceOrder` render
  independently; related movements remain under their order. Every Pedidos UI page uses the same bounded source
  window — up to 15 100-item sales-order and waybill pages — before the merged list is sorted and sliced. This
  prevents duplicated or skipped rows across pagination while keeping Worker subrequests bounded; after that
  safety limit, `hasMore` only describes the loaded window.
- Status pills come from server-derived enums — `internalStatus` (sales/purchase orders),
  `workflowStatus` (waybills), `displayStatus` (invoices/estimates) — mapped to canonical Spanish labels in
  `src/sales-order-display.ts` (mirrored inline in `card-back.html`).
- **Purchase orders and related waybills** are fetched alongside sales orders (independent bounded loops over
  `/purchase-orders` and `/waybills`) and nested under each order by `sourceOrder.id`; orphan/off-page
  relations are dropped. `material`, `refund`, and `unclassified` waybills render beneath sales orders; in
  the `view=orders` response, matching standalone material/return movements render as top-level Pedidos rows.
  Degraded relation fetches add
  `purchaseOrdersError: true` or `waybillsError: true` independently. No extra nested tabs — both
  relation types render as tree children.
- `worker/holded-v2.ts` only builds `app.holded.com` deep-link URLs for document rows (no API client left).
- The internal-API contract is saved under `.context/api-docs/` (`openapi.yaml`, `llms-full.txt`);
  refresh from `https://api.app.electricaferrer.es/internal/v1/openapi.yaml` and
  `https://api.app.electricaferrer.es/llms-full.txt` when it changes. Attachment IDs are opaque
  (and may be filenames); attachment `downloadUrl` values are absolute authenticated URLs that the
  Worker must fetch with its bearer key and proxy to the browser.

## Card-back document view

`public/card-back.html` (inline JS). Auto-loads the first tab (**Partes de trabajo**) when a **customer** is
linked; **Pedidos**, Facturas, and Presupuestos lazy-load on click. Scope toggle is
`Proyecto vinculado | Todos`. Related material/devolución/sin clasificar waybills (kind subtitles beneath
the document number, with status grouped beside the identity) and purchase orders (purple) nest under
their sales order on a shared relation rail. Documents are grouped by their displayed day, with only the hour
on each row. States: skeleton load,
`DATA_NOT_READY` ("Sincronizando…") + retry, quiet relation-degraded notes.

## Common issues / gotchas

- **Unlink/description tag not removed** → must run in the unlink **popup** and pass `mouseEvent` to
  `t.popup`; the card-back iframe can't get a REST write token.
- **401 `UNAUTHORIZED`** from the worker → the call skipped `proxyFetch` or the JWT is invalid. Tests that
  mock `TrelloPowerUp.iframe()` must give it a `jwt()`; the embedded create-contact/create-project forms need an
  `ef-proxy-jwt` message from their parent.
- **`DATA_NOT_READY` (503)** from the worker → internal API still syncing; the UI shows "Sincronizando…"
  with a retry. Not an error to fix.
- **Edge cache lag after deploy** → cache-bust (`?cb=…`) or use the deployment-specific `*.pages.dev` URL.
- **"Missing valid icon"** in card-back-section → icon must be a plain string URL, not `{ dark, light }`.
- **"Invalid return_url"** on OAuth → Trello Power-Up admin allowed origins must include
  `https://trello-link-holded-power-up.pages.dev`.
- **Card-back not refreshing** → register a re-render callback with `t.render(function () { render(); })`.
