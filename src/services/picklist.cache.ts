// Lazy-loaded picklist cache for Autotask field values (queues, statuses, priorities, etc.)

import { Logger } from '../utils/logger.js';

export interface PicklistValue {
  value: string;
  label: string;
  isDefaultValue?: boolean;
  sortOrder?: number;
  isActive?: boolean;
  isSystem?: boolean;
  parentValue?: string;
}

export interface FieldInfo {
  name: string;
  /** Autotask's display label for the field, when it gives one. */
  label?: string;
  dataType: string;
  length?: number;
  isRequired: boolean;
  isReadOnly: boolean;
  isQueryable: boolean;
  isReference: boolean;
  referenceEntityType?: string;
  isPickList: boolean;
  picklistValues?: PicklistValue[];
  picklistParentValueField?: string;
}

/** One custom (user-defined) field definition on an entity. */
export interface UdfDefinition {
  name: string;
  label?: string;
  dataType?: string;
  isRequired: boolean;
  isActive: boolean;
}

type UdfInfoFn = (entityType: string) => Promise<UdfDefinition[]>;

/** Field info and UDF definitions change rarely; re-read them after an hour. */
export const META_CACHE_TTL_MS = 60 * 60 * 1000;

type FieldInfoFn = (entityType: string, opts?: { signal?: AbortSignal }) => Promise<FieldInfo[]>;

export class PicklistCache {
  private cache: Map<string, FieldInfo[]> = new Map();
  private loading: Map<string, Promise<FieldInfo[]>> = new Map();
  private logger: Logger;
  private getFieldInfoFn: FieldInfoFn;
  private getUdfInfoFn: UdfInfoFn | undefined;
  private ttlMs: number;
  private loadedAt: Map<string, number> = new Map();
  private udfCache: Map<string, { at: number; defs: UdfDefinition[] }> = new Map();
  private udfLoading: Map<string, Promise<UdfDefinition[]>> = new Map();

  constructor(
    logger: Logger,
    getFieldInfoFn: FieldInfoFn,
    getUdfInfoFn?: UdfInfoFn,
    ttlMs: number = META_CACHE_TTL_MS,
  ) {
    this.logger = logger;
    this.getFieldInfoFn = getFieldInfoFn;
    this.getUdfInfoFn = getUdfInfoFn;
    this.ttlMs = ttlMs;
  }

  private fresh(at: number | undefined): boolean {
    return at !== undefined && Date.now() - at < this.ttlMs;
  }

  /**
   * UDF definitions for an entity (lazy-loaded, cached for the TTL, concurrent
   * callers share one request). Rejects on a failed lookup; nothing is cached.
   */
  async getUdfDefinitions(entityType: string): Promise<UdfDefinition[]> {
    if (!this.getUdfInfoFn) throw new Error('UDF definitions are not available');
    const hit = this.udfCache.get(entityType);
    if (hit && this.fresh(hit.at)) return hit.defs;
    const pending = this.udfLoading.get(entityType);
    if (pending) return pending;
    const load = this.getUdfInfoFn(entityType);
    this.udfLoading.set(entityType, load);
    try {
      const defs = await load;
      this.udfCache.set(entityType, { at: Date.now(), defs });
      return defs;
    } finally {
      this.udfLoading.delete(entityType);
    }
  }

  /**
   * Get field info for an entity type (lazy-loaded, cached)
   */
  async getFields(entityType: string, opts?: { signal?: AbortSignal }): Promise<FieldInfo[]> {
    // Return cached if available
    if (this.cache.has(entityType) && this.fresh(this.loadedAt.get(entityType))) {
      return this.cache.get(entityType)!;
    }

    // If already loading, wait for that promise
    if (this.loading.has(entityType)) {
      return this.loading.get(entityType)!;
    }

    // Cancellable load: kept out of `loading` so an abort cannot reject a
    // promise other callers are sharing, and cached only on success.
    if (opts?.signal) {
      const fields = await this.loadFields(entityType, opts.signal);
      this.cache.set(entityType, fields);
      this.loadedAt.set(entityType, Date.now());
      return fields;
    }

    // Start loading
    const loadPromise = this.loadFields(entityType);
    this.loading.set(entityType, loadPromise);

    try {
      const fields = await loadPromise;
      this.cache.set(entityType, fields);
      this.loadedAt.set(entityType, Date.now());
      return fields;
    } finally {
      this.loading.delete(entityType);
    }
  }

  /**
   * Get picklist values for a specific field on an entity type
   */
  async getPicklistValues(entityType: string, fieldName: string): Promise<PicklistValue[]> {
    const fields = await this.getFields(entityType);
    const field = fields.find(f => f.name.toLowerCase() === fieldName.toLowerCase());

    if (!field || !field.isPickList || !field.picklistValues) {
      return [];
    }

    return field.picklistValues.filter(v => v.isActive !== false);
  }

  /**
   * Get queues (picklist values for the queueID field on Tickets)
   */
  async getQueues(): Promise<PicklistValue[]> {
    return this.getPicklistValues('Tickets', 'queueID');
  }

  /**
   * Get ticket statuses
   */
  async getTicketStatuses(): Promise<PicklistValue[]> {
    return this.getPicklistValues('Tickets', 'status');
  }

  /**
   * Get ticket priorities
   */
  async getTicketPriorities(): Promise<PicklistValue[]> {
    return this.getPicklistValues('Tickets', 'priority');
  }

  /**
   * Clear cache (e.g., if picklist values change)
   */
  clearCache(entityType?: string): void {
    if (entityType) {
      this.cache.delete(entityType);
      this.loadedAt.delete(entityType);
      this.udfCache.delete(entityType);
    } else {
      this.cache.clear();
      this.loadedAt.clear();
      this.udfCache.clear();
    }
  }

  private async loadFields(entityType: string, signal?: AbortSignal): Promise<FieldInfo[]> {
    this.logger.debug(`Loading field info for entity: ${entityType}`);
    try {
      const fields = signal
        ? await this.getFieldInfoFn(entityType, { signal })
        : await this.getFieldInfoFn(entityType);
      this.logger.debug(`Loaded ${fields.length} fields for ${entityType}`);
      return fields;
    } catch (error) {
      // Rethrow every failure (abort or vendor) so getFields never caches an
      // empty result; the next call retries. Callers decide how to degrade.
      if (!(error instanceof Error && error.name === 'AbortError')) {
        this.logger.error(`Failed to load field info for ${entityType}:`, error);
      }
      throw error;
    }
  }
}
