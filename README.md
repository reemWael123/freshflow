# FreshFlow — Wholesale Fresh-Food Distribution Operations Platform

FreshFlow is an enterprise Angular 19.2 (standalone components, Signals-first state + RxJS, SSR enabled) frontend application for managing wholesale fresh-food distribution operations across restaurants, hotels, cafes, and retail chains.

The application enforces strict commercial, inventory, cold-chain shelf-life, pricing, credit exposure, optimistic concurrency, partial fulfillment, and substitution invariants on top of a deterministic in-memory + browser-persisted Mock API backed by an unmodified seed dataset (`src/app/core/api/seed-data.json`).

---

## 1. Prerequisites & Setup

- **Node.js**: v20+ (LTS recommended)
- **npm**: v10+
- **Chrome / Chromium**: Required for headless unit/integration tests (`ChromeHeadless`)

Install dependencies:

```bash
npm install
```

### Run Commands

| Task | Command |
| :--- | :--- |
| Development server (HMR) | `npm start` (or `npx ng serve`) |
| Production + SSR build | `npm run build` (or `npx ng build`) |
| Serve built SSR app locally | `npm run serve:ssr:DistributionTask` (`node dist/distribution-task/server/server.mjs`, default `http://localhost:4000`) |
| Unit & Workflow Integration Tests (headless) | `npx ng test --watch=false --browsers=ChromeHeadless` |
| TypeScript strict check (app) | `npx tsc --noEmit -p tsconfig.app.json` |
| TypeScript strict check (specs) | `npx tsc --noEmit -p tsconfig.spec.json` |

---

## 2. Architecture Overview

FreshFlow uses a layered, strongly typed Angular 19 architecture with **no NgRx or unnecessary third-party state libraries**:

```text
src/app/
├── core/
│   ├── models/                # Strict readonly domain & API TypeScript interfaces
│   ├── domain/                # Pure, framework-free business rule functions + unit tests
│   │   ├── date.utils.ts          # Strict ISO calendar parsing & day difference helpers
│   │   ├── quantity.utils.ts      # Fail-closed finite numeric validation helpers
│   │   ├── inventory.rules.ts     # Batch metrics, shelf-life eligibility, FEFO, optimistic version check
│   │   ├── pricing.rules.ts       # Contract agreements, promotions, stacking, immutable snapshot comparison
│   │   ├── credit.rules.ts        # Projected exposure, open order reservations, distinct blocker codes
│   │   ├── order-lifecycle.rules.ts # Line progress, ledger vs legacy accounting, transition guards
│   │   ├── substitution.rules.ts  # Advisory substitute check, price impact, no-auto-allocation contract
│   │   └── dashboard.rules.ts     # Authoritative operational KPIs & drill-down alerts
│   ├── services/
│   │   ├── clock.service.ts       # Deterministic business clock anchored to meta.asOf (2026-12-01T09:00:00+02:00)
│   │   └── storage.service.ts     # SSR-safe localStorage wrapper guarded by isPlatformBrowser(PLATFORM_ID)
│   ├── api/
│   │   ├── seed-data.json         # Pristine, byte-for-byte immutable seed dataset
│   │   ├── freshflow-api.contract.ts  # Typed FreshFlowApi interface + FRESHFLOW_API InjectionToken
│   │   ├── mock-freshflow-store.ts    # Deep-clone isolated state store, browser persistence, atomic commits, idempotency
│   │   └── mock-freshflow-api.service.ts # Full read/write API + deterministic simulation hooks
│   ├── state/
│   │   ├── operations.store.ts    # Central Signals-first + RxJS (switchMap) facade used by all views
│   │   ├── toast.service.ts       # Global operational toast notifications
│   │   └── confirm.service.ts     # Accessible confirmation dialog state service
│   └── integration/
│       └── workflows.integration.spec.ts # End-to-end integration tests for Workflows A–H
├── layout/
│   └── app-shell/             # Responsive sidebar, topbar, breadcrumbs, clock pill, global banners, Simulation Drawer
├── shared/
│   ├── components/            # Reusable standalone OnPush UI primitives (StatusBadge, AlertBanner, EmptyState, ConfirmDialog, ToastContainer, NotFoundPage)
│   └── pipes/                 # EgpCurrencyPipe, StatusLabelPipe
└── features/                  # 7 lazy-loaded feature modules (all standalone, ChangeDetectionStrategy.OnPush)
    ├── dashboard/             # /dashboard
    ├── orders/                # /orders, /orders/:id
    ├── inventory/             # /inventory
    ├── allocation/            # /allocation
    ├── customers/             # /customers, /customers/:id
    ├── fulfillment/           # /fulfillment
    └── substitutions/         # /substitutions
```

### Architectural Guarantees
- **Standalone & `OnPush` everywhere**: Every component is standalone with `ChangeDetectionStrategy.OnPush` and separate `.ts` / `.html` / `.scss` files.
- **Lazy-loaded routes**: Every feature view is lazy-loaded via `loadComponent` inside `AppShellComponent`.
- **Single source of truth**: UI components never touch `MockFreshFlowStore` or `seed-data.json` directly; all reads flow reactively from `OperationsStore` signals and all writes go through `FRESHFLOW_API`.
- **Stale-response-safe order search**: `OperationsStore` uses an RxJS `Subject` + `switchMap` pipeline so slower earlier search responses never overwrite faster newer queries.
- **No fake optimistic success**: Mutations expose explicit `idle | pending | success | error | conflict` phases and update authoritative signals only after API confirmation.

---

## 3. Feature Modules

1. **Operational Dashboard (`/dashboard`)**
   - Live KPI cards and clickable drill-down alert queues derived from runtime state: Pending Review Orders, Allocation / Integrity Issues, Expiring Batches (relative to `meta.asOf`), Dispatch Queue, Credit & Account Alerts, and Pending Substitutions.
2. **Orders Workspace (`/orders` & `/orders/:id`)**
   - Debounced, stale-safe search & status/alert filtering with pagination and full commercial summary columns.
   - Order Detail workspace showing commercial review (`Approve`, `Place on Hold`, `Release Hold`), full Credit Exposure Breakdown, Line-by-Line Progress (Requested / Fulfilled / Remaining / Active Ledger / Legacy Provenance / Integrity Flags), Pricing Snapshot vs. Live Price comparison, Active Allocations (with release action), Shipment History, and Substitutions panel.
   - Line-level `Mark Resolved` workflow for intentionally closing partially fulfilled lines with an audit note.
3. **Inventory & Batch Management (`/inventory`)**
   - Product-level rollup view and Batch-level ledger table with warehouse, status, expiry window, and search filters.
   - Explicit formula visibility (`Available = Received - Allocated - Dispatched`), immutable `receivedQty`, batch version badge, and interactive Batch Inspector showing active order allocations with one-click Release Allocation.
4. **Multi-Batch Allocation Workbench (`/allocation`)**
   - Order and line selector with real-time shelf-life eligibility evaluation against `order.requestedDeliveryDate` and the customer's `minimumRemainingShelfLifeDays`.
   - Advisory FEFO (First-Expired, First-Out) suggestions with one-click "Auto-fill FEFO" helper (never forcing or hiding manual control).
   - Multi-batch split input form validated atomically before and during commit, with inline `VERSION_CONFLICT` recovery banner and one-click authoritative refresh.
5. **Customers, Credit & Pricing (`/customers` & `/customers/:id`)**
   - Customer directory with status badges, credit utilization progress bars, and alert-only filtering.
   - Customer Detail workspace showing credit exposure math (outstanding balance, open order reservations, projected total, utilization, distinct blockers), active Pricing Agreements, Promotion Stacking rules, and a controlled **Live Price Simulation** card demonstrating that changing a live product or contract price never alters historical `orderItem.unitPriceSnapshot`.
6. **Fulfillment & Partial Dispatch (`/fulfillment`)**
   - Dispatch queue supporting multi-shipment partial dispatches from both ledger-backed allocations (`LEDGER_ALLOCATION`) and pre-seeded legacy commitments (`LEGACY_ALLOCATION`).
   - Preserves original `requestedQty`, deducts ledger allocations atomically (`allocatedQty -> dispatchedQty`), keeps orders `PARTIALLY_FULFILLED` until every line reaches `remainingQty === 0` or `RESOLVED`, and displays full shipment history.
7. **Substitutions Queue (`/substitutions`)**
   - Review queue for pending/approved/rejected substitutions (`SUB-001` on `ORD-1003` / `OI-4` pre-seeded) plus a Propose Substitution form.
   - Displays price impact (original snapshot vs. proposed price) and advisory warnings when a proposed product is outside `requestedProduct.substitutableWith`.
   - Explicitly separates substitution approval from stock allocation: approving a substitution **never** auto-allocates replacement inventory, instead providing a direct link to the Allocation Workbench for the approved replacement product.

---

## 4. Core Business Rules & Key Design Decisions

### Business Clock (`meta.asOf`)
- Current business date/time is anchored deterministically to `seed-data.json`'s `meta.asOf` (`2026-12-01T09:00:00+02:00`, `EGP`, `Africa/Cairo`) via `ClockService`.
- **Two distinct date references**:
  - Inventory expiry warnings on Dashboard/Inventory evaluate `expiryDate` relative to **`meta.asOf` (`2026-12-01`)**.
  - Allocation shelf-life eligibility evaluates `expiryDate` relative to **`order.requestedDeliveryDate`** against `customer.minimumRemainingShelfLifeDays`.

### Conflict A — `B-001` Optimistic Concurrency vs. Shelf-Life Eligibility
- `B-001` (v3, expires `2026-12-05`) has only 1 remaining day on `ORD-1001`'s requested delivery date (`2026-12-04`), while `CUST-001` requires at least 3 days. `B-001` is therefore **permanently ineligible** for `ORD-1001` — shelf-life validation is never bypassed.
- In `MockFreshFlowApiService.allocate()` and `allocateMultiple()`, **optimistic concurrency (`checkExpectedVersion`) runs BEFORE shelf-life and business eligibility validation**. Submitting a stale `expectedBatchVersion` for `B-001` returns `VERSION_CONFLICT` with the authoritative server batch and zero mutation; retrying with the current version then triggers `BATCH_INELIGIBLE`.
- For full end-to-end UI recovery demos (conflict -> refresh -> successful allocation), the Simulation Drawer supports triggering a concurrent event on any selectable eligible batch (such as **`B-002`** for `ORD-1001`).

### Conflict B — Pre-Seeded Legacy Allocations (`ORD-1004`, `ORD-1011`, `ORD-1017`)
- Pre-seeded `ALLOCATED` orders in `seed-data.json` do not include batch-level allocation records linking them to specific inventory batches.
- FreshFlow **never fabricates batch IDs** and **never mutates an arbitrary batch** during legacy dispatch:
  - Dispatching pre-seeded legacy commitments persists fulfillment lines with `source: 'LEGACY_ALLOCATION'`, `batchId: null`, and `allocationId: null`.
  - New ledger allocations are rejected when existing legacy commitments already cover the remaining quantity on a line (preventing silent double-allocation).
  - **Documented Conservative Limitation**: Because dispatched legacy quantities cannot be attributed to a specific batch's `allocatedQty`, historical `allocatedQty` values on pre-seeded batches remain untouched when legacy orders are dispatched. This conservative policy guarantees zero fabricated inventory corruption, with the known trade-off that reported available inventory on affected products may temporarily be conservatively under-reported until physical stock reconciliation. This limitation is explicitly surfaced in the Order Detail and Fulfillment UI whenever legacy unknown-provenance lines are present.

### Credit Exposure & Distinct Commercial Blockers
- Projected exposure = `customer.outstandingBalance + sum(creditReservation of distinct open orders)` across `PENDING_REVIEW`, `APPROVED`, `PARTIALLY_ALLOCATED`, `ALLOCATED`, `PARTIALLY_FULFILLED`, and `ON_HOLD` (each open order counted exactly once).
- `order.creditReservation` is treated as authoritative and displayed separately from `lineSubtotal` (never silently overwritten; mismatches like `ORD-1001`'s `20,000 EGP` reservation vs `10,500 EGP` subtotal are explicitly surfaced).
- `ACCOUNT_ON_HOLD`, `CREDIT_BLOCK`, `ORDER_ON_HOLD`, and `DATA_INTEGRITY_ERROR` are modeled and surfaced as distinct blocker codes:
  - `ORD-1005` (`CUST-005`): triggers `ACCOUNT_ON_HOLD`, `CREDIT_BLOCK`, and `ORDER_ON_HOLD`.
  - `ORD-1019` (`CUST-003`): triggers `ORDER_ON_HOLD` only on an `ACTIVE` customer within credit limit, and can be explicitly released via `RELEASE_HOLD`.

### Data Integrity & Over-Fulfillment Fail-Closed Policy
- Invalid numeric quantities (`NaN`, `±Infinity`, negative, missing) are never coerced silently to `0`. They fail closed with explicit integrity flags (`hasIntegrityIssues`, `DATA_INTEGRITY_ERROR`).
- Over-fulfilled lines (`fulfilledQty > requestedQty`) set `isOverFulfilled: true`, `overFulfilledQty > 0`, raise critical dashboard alerts, block further allocation/dispatch, and prevent the order from being marked cleanly `FULFILLED`.

### Substitutions & Approved Replacement Quantity (`effectiveTargetQty`)
- Substitutions preserve the original `OrderItem.productId`, `requestedQty`, and `unitPriceSnapshot` permanently.
- Approval (`PENDING_CUSTOMER_APPROVAL -> APPROVED`) never auto-allocates stock, and the API rejects approving a substitution while active ledger or legacy commitments still exist for the original product (requiring explicit release/reconciliation first).
- Proposals are rejected at the API layer on `FULFILLED` orders, completely fulfilled lines, or `RESOLVED` lines.
- **Approved Replacement Quantity Rule**: While `item.requestedQty` remains immutable, an `APPROVED` substitution sets `OrderLineProgress.effectiveTargetQty = priorOriginalFulfilledQty + substitution.proposedQty` (which equals `substitution.proposedQty` when zero original units were dispatched beforehand). Allocation caps, remaining quantity, over-fulfillment checks, and order completion all follow `effectiveTargetQty` consistently.

### Idempotency, Atomic Writes & Optimistic Concurrency
- Every write command carries an `operationId`. Replaying the same `operationId` with the same payload returns the cached result without double-mutating state; reusing an `operationId` with a different payload returns `IDEMPOTENCY_CONFLICT`.
- Multi-batch allocations (`allocateMultiple`) reject duplicate `batchId` entries and validate all entries before committing; if any entry fails concurrency or business validation, zero batches are modified.
- Optimistic concurrency (`VERSION_CONFLICT`) is enforced on `allocate`, `allocateMultiple`, `releaseAllocation` (`expectedBatchVersion`), `reviewOrder` (`expectedOrderVersion`), and `createFulfillment` (`expectedOrderVersion` and ledger `expectedBatchVersion`).
- Line remainder resolution (`resolveOrderLine`) is guarded at the API layer to `PARTIALLY_FULFILLED` orders with open remaining quantity, zero active allocations, and zero integrity issues.

---

## 5. Simulation Controls & Demo Walkthroughs

Open the **Simulation & Reset** drawer from the sidebar footer (or topbar button) to test asynchronous resilience and concurrency deterministically:

1. **Concurrent Inventory Event (`EVT-001` on `B-001` or any selectable batch such as `B-002`)**
   - Updates the server-side batch version and deducts available stock **without** refreshing client-cached versions, so the next allocation attempt triggers a real `VERSION_CONFLICT` banner displaying the authoritative server state and a one-click Refresh button.
2. **Fail Next Write (`NETWORK`)**
   - Arms a deterministic `NETWORK` error on the next write operation. Verifies zero partial state mutation and clean user retry.
3. **Stale Search Delay Mode (Scenario #9)**
   - Introduces inverse delay on `getOrders(filter)` (shorter queries take longer than longer queries) so rapid typing in the Orders search box proves RxJS `switchMap` prevents stale earlier results from overwriting newer ones.
4. **API Latency Toggle**
   - Toggle simulated async network latency (`250–900ms` reads / `500–1400ms` writes) on or off.
5. **Live Price Simulation (Customers Detail)**
   - Modify a live product base price or customer pricing agreement and verify historical `orderItem.unitPriceSnapshot` values remain immutable on existing orders.
6. **Reset Dataset**
   - Clears persisted browser storage and restores the in-memory store to the pristine `seed-data.json` snapshot.

---

## 6. SSR Configuration & Production Deployment Note

- All routes render on the server via `RenderMode.Server` in `src/app/app.routes.server.ts`.
- `OperationsStore` bootstraps deterministically from a pristine clone of `seed-data.json` for SSR parity and hydrates any persisted browser edits in `afterNextRender`, avoiding Angular hydration mismatches (`NG0500` / `NG0501`).
- `StorageService` guards all `localStorage` access behind `isPlatformBrowser(PLATFORM_ID)`.
- **Host Header Security (`allowedHosts`)**: In `angular.json`, `projects.DistributionTask.architect.build.options.security.allowedHosts` is configured to `["localhost", "127.0.0.1"]` so local SSR serving (`node dist/distribution-task/server/server.mjs`) accepts local `Host` headers without falling back to CSR. For production deployments behind a custom domain, set the `NG_ALLOWED_HOSTS` environment variable (or update `allowedHosts` in `angular.json`) to your authoritative hostnames.

---

## 7. Testing & Verification

The project includes **100 automated Karma/Jasmine tests** covering:
- **Pure Domain Rules (Phase 1 + Review Hardening)**: Inventory invariants & non-finite guards, shelf-life eligibility & FEFO, pricing agreements & promotion stacking, credit exposure & distinct blockers, order lifecycle progress & ledger/legacy reconciliation, fulfillment status filtering, approved substitution `effectiveTargetQty` (`proposedQty` equal/less/greater/partial & invalid), substitution evaluation, and dashboard alerts.
- **Core Services**: SSR-safe `StorageService` and deterministic `ClockService`.
- **Mock API (`mock-freshflow-api.service.spec.ts`)**: Deep-clone isolation, deterministic `NETWORK` rollback, `B-001` optimistic concurrency before shelf-life check, idempotent replay & `IDEMPOTENCY_CONFLICT`, atomic `allocateMultiple` rollback & duplicate `batchId` rejection, `resolveOrderLine` order-status guards, substitution lifecycle & active-allocation approval guards, end-to-end `proposedQty` enforcement, `AVAILABLE`/non-expired restriction on `triggerConcurrentInventoryEvent`, optimistic concurrency on `reviewOrder` and `createFulfillment`, partial allocation release preserving `dispatchedQty`, immutable snapshot during live price simulation, and dataset reset.
- **State Facade (`operations.store.spec.ts`)**: Cross-module Signal synchronization, RxJS `switchMap` stale search cancellation, mutation lifecycle phases (`pending -> conflict / success`), and duplicate in-flight write prevention.
- **Component UI & Routing Regression Tests (`review-fixes.component.spec.ts`)**: `AllocationPageComponent` banner navigation & reactive `queryParamMap`, `CustomerDetailPageComponent` target-switch reset & `livePricingCatalog` rendering, and `OrderDetailPageComponent` stable `orderItemId` price comparison matching.
- **End-to-End Business Workflows (`workflows.integration.spec.ts`)**: Full integration coverage of all 8 workflows (**A–H**).

---

## 8. Known Limitations & Future Improvements

- **Client-side Mock Persistence**: Mutations persist to `localStorage` in the browser and reset per server process on SSR cold starts; connecting to a real backend only requires swapping the `FRESHFLOW_API` provider in `src/app/app.config.ts`.
- **Browser E2E Framework**: The project uses Angular's installed Karma + Jasmine (`ChromeHeadless`) test runner for unit and workflow integration tests, complemented by headless Chrome CDP SSR/hydration verification; Playwright or Cypress could be added for automated visual regression testing.
- **Legacy Batch Reconciliation**: Pre-seeded `ALLOCATED` orders without historical batch links remain conservatively accounted under `LEGACY_ALLOCATION` until an external warehouse stocktake reconciles batch-level reservations.

---

## 9. AI Usage Disclosure

AI assistance (Antigravity / Gemini) was used during development to scaffold domain rule modules, the Mock API simulation layer, Signals-first state management, Angular standalone UI components, unit/workflow tests, and documentation. All business invariants, edge cases (including non-finite numeric handling, ledger vs. legacy reconciliation, optimistic concurrency ordering, and SSR host/hydration behavior), builds, tests, and runtime checks were explicitly verified against the project specification and executed locally.
