import { hydrateInventoryBatch } from '../domain';
import {
  ApiResult,
  FreshFlowRuntimeDataset,
  FreshFlowSeedDataset,
  OperationalEventLogEntry,
  RuntimeSimulationState,
  ServerEvent
} from '../models';
import { StorageService } from '../services/storage.service';
import rawSeedData from './seed-data.json';

const STORAGE_KEY = 'freshflow_mock_runtime_v1';

interface IdempotencyRecord {
  readonly payloadHash: string;
  readonly result: ApiResult<unknown>;
}

interface PersistedMockState {
  readonly datasetVersion: string;
  readonly dataset: FreshFlowRuntimeDataset;
  readonly seedPreAllocatedOrderIds: readonly string[];
  readonly events: readonly OperationalEventLogEntry[];
  readonly idempotency: readonly (readonly [string, IdempotencyRecord])[];
  readonly appliedConcurrentEvents: readonly ServerEvent[];
  readonly lastResetAt: string | null;
  readonly sequence: number;
}

export function deepClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function buildPristineRuntimeDataset(): {
  dataset: FreshFlowRuntimeDataset;
  seedPreAllocatedOrderIds: string[];
} {
  const seed = deepClone(rawSeedData as unknown as FreshFlowSeedDataset);
  const seedPreAllocatedOrderIds = seed.orders
    .filter((o) => o.status === 'ALLOCATED')
    .map((o) => o.id);

  const dataset: FreshFlowRuntimeDataset = {
    ...seed,
    inventoryBatches: seed.inventoryBatches.map(hydrateInventoryBatch),
    allocations: []
  };

  return { dataset, seedPreAllocatedOrderIds };
}

/**
 * Centralized authoritative in-memory repository for FreshFlow.
 * - Always initializes from a deep clone of `seed-data.json` (never mutates seed).
 * - Persists state in browser contexts via SSR-safe `StorageService`.
 * - Exposes only cloned snapshots so external callers cannot mutate internal state.
 */
export class MockFreshFlowStore {
  private dataset!: FreshFlowRuntimeDataset;
  private seedPreAllocatedOrderIds!: Set<string>;
  private events: OperationalEventLogEntry[] = [];
  private idempotencyMap = new Map<string, IdempotencyRecord>();
  private appliedConcurrentEvents: ServerEvent[] = [];
  private lastResetAt: string | null = null;
  private sequence = 100;

  private latencyEnabled = true;
  private failNextWrite = false;
  private staleSearchDelayEnabled = false;
  private hydratedFromBrowserStorage = false;

  constructor(private readonly storage: StorageService) {
    this.initializeFromSeed();
    if (this.storage.isPersistentBrowserStorage) {
      this.tryHydrateFromStorage();
    }
  }

  private initializeFromSeed(): void {
    const pristine = buildPristineRuntimeDataset();
    this.dataset = pristine.dataset;
    this.seedPreAllocatedOrderIds = new Set(pristine.seedPreAllocatedOrderIds);
    this.events = [];
    this.idempotencyMap.clear();
    this.appliedConcurrentEvents = [];
    this.sequence = 100;
  }

  /**
   * Attempts to hydrate persisted runtime state when running in the browser.
   * Safe to call post-hydration without affecting SSR output.
   */
  tryHydrateFromStorage(): boolean {
    if (!this.storage.isPersistentBrowserStorage || this.hydratedFromBrowserStorage) {
      return false;
    }
    this.hydratedFromBrowserStorage = true;

    const raw = this.storage.getItem(STORAGE_KEY);
    if (!raw) {
      return false;
    }

    try {
      const parsed = JSON.parse(raw) as PersistedMockState;
      const expectedVersion = (rawSeedData as unknown as FreshFlowSeedDataset).meta.datasetVersion;
      if (parsed.datasetVersion !== expectedVersion || !parsed.dataset) {
        return false;
      }

      this.dataset = deepClone(parsed.dataset);
      this.seedPreAllocatedOrderIds = new Set(parsed.seedPreAllocatedOrderIds ?? []);
      this.events = deepClone(parsed.events ?? []).slice();
      this.idempotencyMap = new Map(deepClone(parsed.idempotency ?? []));
      this.appliedConcurrentEvents = deepClone(parsed.appliedConcurrentEvents ?? []).slice();
      this.lastResetAt = parsed.lastResetAt ?? null;
      this.sequence = typeof parsed.sequence === 'number' ? parsed.sequence : 100;
      return true;
    } catch {
      this.storage.removeItem(STORAGE_KEY);
      return false;
    }
  }

  private persist(): void {
    if (!this.storage.isPersistentBrowserStorage) {
      return;
    }

    const payload: PersistedMockState = {
      datasetVersion: this.dataset.meta.datasetVersion,
      dataset: this.dataset,
      seedPreAllocatedOrderIds: Array.from(this.seedPreAllocatedOrderIds),
      events: this.events,
      idempotency: Array.from(this.idempotencyMap.entries()),
      appliedConcurrentEvents: this.appliedConcurrentEvents,
      lastResetAt: this.lastResetAt,
      sequence: this.sequence
    };

    this.storage.setItem(STORAGE_KEY, JSON.stringify(payload));
  }

  getDatasetSnapshot(): FreshFlowRuntimeDataset {
    return deepClone(this.dataset);
  }

  getSeedPreAllocatedOrderIds(): ReadonlySet<string> {
    return new Set(this.seedPreAllocatedOrderIds);
  }

  getEventsSnapshot(): OperationalEventLogEntry[] {
    return deepClone(this.events);
  }

  getSimulationState(): RuntimeSimulationState {
    return {
      latencyEnabled: this.latencyEnabled,
      failNextWrite: this.failNextWrite,
      staleSearchDelayEnabled: this.staleSearchDelayEnabled,
      conflictBatchIds: [...this.dataset.simulation.conflictBatchIds],
      appliedConcurrentEvents: deepClone(this.appliedConcurrentEvents),
      lastResetAt: this.lastResetAt
    };
  }

  setLatencyEnabled(enabled: boolean): void {
    this.latencyEnabled = enabled;
  }

  setFailNextWrite(enabled: boolean): void {
    this.failNextWrite = enabled;
  }

  consumeFailNextWrite(): boolean {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      return true;
    }
    return false;
  }

  setStaleSearchDelayEnabled(enabled: boolean): void {
    this.staleSearchDelayEnabled = enabled;
  }

  isLatencyEnabled(): boolean {
    return this.latencyEnabled;
  }

  isStaleSearchDelayEnabled(): boolean {
    return this.staleSearchDelayEnabled;
  }

  nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}-${this.sequence}`;
  }

  lookupIdempotency(
    operationId: string,
    payloadHash: string
  ):
    | { readonly status: 'MISS' }
    | { readonly status: 'REPLAY'; readonly result: ApiResult<unknown> }
    | { readonly status: 'CONFLICT' } {
    const existing = this.idempotencyMap.get(operationId);
    if (!existing) {
      return { status: 'MISS' };
    }
    if (existing.payloadHash !== payloadHash) {
      return { status: 'CONFLICT' };
    }
    return { status: 'REPLAY', result: deepClone(existing.result) };
  }

  /**
   * Atomically commits a new dataset snapshot, optional operational event,
   * optional concurrent server event, and optional idempotency result.
   */
  commitAtomic(params: {
    readonly nextDataset: FreshFlowRuntimeDataset;
    readonly event?: OperationalEventLogEntry;
    readonly serverEvent?: ServerEvent;
    readonly idempotency?: {
      readonly operationId: string;
      readonly payloadHash: string;
      readonly result: ApiResult<unknown>;
    };
  }): void {
    this.dataset = deepClone(params.nextDataset);
    if (params.event) {
      this.events = [deepClone(params.event), ...this.events].slice(0, 100);
    }
    if (params.serverEvent) {
      this.appliedConcurrentEvents = [
        deepClone(params.serverEvent),
        ...this.appliedConcurrentEvents
      ];
    }
    if (params.idempotency) {
      this.idempotencyMap.set(params.idempotency.operationId, {
        payloadHash: params.idempotency.payloadHash,
        result: deepClone(params.idempotency.result)
      });
    }
    this.persist();
  }

  recordIdempotentFailure(
    operationId: string,
    payloadHash: string,
    result: ApiResult<unknown>
  ): void {
    this.idempotencyMap.set(operationId, {
      payloadHash,
      result: deepClone(result)
    });
    this.persist();
  }

  reset(resetAtIso: string): void {
    this.storage.removeItem(STORAGE_KEY);
    this.initializeFromSeed();
    this.failNextWrite = false;
    this.staleSearchDelayEnabled = false;
    this.lastResetAt = resetAtIso;
    this.events = [
      {
        id: this.nextId('LOG'),
        at: resetAtIso,
        type: 'DATASET_RESET',
        targetId: 'SEED',
        description: 'Dataset reset to pristine seed-data.json state.'
      }
    ];
    this.persist();
  }
}
