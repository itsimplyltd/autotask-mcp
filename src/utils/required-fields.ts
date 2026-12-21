// Shared required-fields check for the create previews.
//
// Autotask's own `/{Entity}/entityInformation/fields` says which fields are
// required and which picklist values exist. Given an entity and a proposed
// payload, this returns what Autotask would reject: required fields that are
// missing, picklist values that are not in the list (or are inactive), and
// fields the entity does not have. Nothing is hard-coded per entity.
//
// Fail soft: when the metadata call fails the result says it could not be
// checked (`checked: false`) and invents no rules.
//
// Field metadata is cached per entity for about an hour (per checker
// instance, which is per process in practice). A failed lookup is never cached.

import type { FieldInfo } from '../services/picklist.cache.js';
import type { Logger } from './logger.js';

/** Re-read an entity's field metadata after an hour. */
export const REQUIRED_FIELDS_TTL_MS = 60 * 60 * 1000;

export type FieldFetcher = (entityType: string) => Promise<FieldInfo[]>;

export interface FieldIssue {
  name: string;
  /** Human label: Autotask's own when it gives one, else the name spelled out. */
  label: string;
}

export interface InvalidPicklistIssue extends FieldIssue {
  value: unknown;
  reason: 'not in the picklist' | 'inactive';
  /** A few valid choices, as "value = label". */
  valid: string[];
}

export interface FieldCheck {
  /** false when the metadata could not be read; the lists are then empty. */
  checked: boolean;
  missing: FieldIssue[];
  invalid: InvalidPicklistIssue[];
  unknown: string[];
  note?: string;
}

export interface CheckOptions {
  /** Payload keys that are tool arguments, not Autotask fields (never reported unknown). */
  ignoreKeys?: readonly string[];
  /** Report payload keys that are not fields of the entity. Default true. */
  checkUnknown?: boolean;
}

export const UNCHECKED_NOTE =
  'Could not check required fields: Autotask field information was unavailable, so this preview cannot say whether Autotask will accept it.';

const MAX_VALID_LISTED = 10;

/** "companyName" -> "Company Name"; "address1" -> "Address 1"; "companyID" -> "Company ID". */
export function humaniseFieldName(name: string): string {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-zA-Z])(\d)/g, '$1 $2');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function isBlank(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
}

const labelOf = (f: FieldInfo): string => (typeof f.label === 'string' && f.label.trim() ? f.label : humaniseFieldName(f.name));

export class RequiredFieldsChecker {
  private cache = new Map<string, { at: number; fields: FieldInfo[] }>();

  constructor(
    private readonly fetchFields: FieldFetcher,
    private readonly logger: Logger,
    private readonly ttlMs: number = REQUIRED_FIELDS_TTL_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Field metadata for an entity, cached. Rejects when Autotask cannot be read. */
  async getFields(entity: string): Promise<FieldInfo[]> {
    const hit = this.cache.get(entity);
    if (hit && this.now() - hit.at < this.ttlMs) return hit.fields;
    const fields = await this.fetchFields(entity);
    this.cache.set(entity, { at: this.now(), fields });
    return fields;
  }

  clearCache(): void {
    this.cache.clear();
  }

  async check(entity: string, payload: Record<string, unknown>, opts: CheckOptions = {}): Promise<FieldCheck> {
    let fields: FieldInfo[];
    try {
      fields = await this.getFields(entity);
    } catch (error) {
      this.logger.warn(
        `Required-fields check for ${entity} unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { checked: false, missing: [], invalid: [], unknown: [], note: UNCHECKED_NOTE };
    }
    if (!Array.isArray(fields) || fields.length === 0) {
      return { checked: false, missing: [], invalid: [], unknown: [], note: UNCHECKED_NOTE };
    }

    const byName = new Map(fields.map((f) => [f.name.toLowerCase(), f]));
    const missing: FieldIssue[] = [];
    for (const f of fields) {
      if (!f.isRequired || f.isReadOnly || f.name === 'id') continue;
      if (isBlank(payload[f.name])) missing.push({ name: f.name, label: labelOf(f) });
    }

    const invalid: InvalidPicklistIssue[] = [];
    const unknown: string[] = [];
    const ignore = new Set(opts.ignoreKeys ?? []);
    for (const [key, value] of Object.entries(payload)) {
      if (value === undefined || ignore.has(key)) continue;
      const f = byName.get(key.toLowerCase());
      if (!f) {
        if (opts.checkUnknown !== false && key !== 'userDefinedFields') unknown.push(key);
        continue;
      }
      if (!f.isPickList || isBlank(value) || !Array.isArray(f.picklistValues) || f.picklistValues.length === 0) continue;
      const match = f.picklistValues.find((p) => String(p.value) === String(value));
      const active = f.picklistValues.filter((p) => p.isActive !== false);
      const reason = !match ? 'not in the picklist' : match.isActive === false ? 'inactive' : undefined;
      if (reason) {
        invalid.push({
          name: f.name,
          label: labelOf(f),
          value,
          reason,
          valid: active.slice(0, MAX_VALID_LISTED).map((p) => `${p.value} = ${p.label}`),
        });
      }
    }
    return { checked: true, missing, invalid, unknown };
  }
}

/** True when the check found something Autotask would reject (or could not check). */
export function hasFieldProblems(check: FieldCheck | undefined): boolean {
  return !!check && (check.missing.length > 0 || check.invalid.length > 0 || check.unknown.length > 0);
}

/** One line per problem, by label and name. Empty when there is nothing to report. */
export function describeFieldCheck(check: FieldCheck | undefined, skipKeys: ReadonlySet<string> = new Set()): string[] {
  if (!check) return [];
  const lines: string[] = [];
  for (const m of check.missing) {
    if (skipKeys.has(m.name)) continue;
    lines.push(`Missing required field: ${m.label} (${m.name}).`);
  }
  for (const i of check.invalid) {
    if (skipKeys.has(i.name)) continue;
    lines.push(
      `Invalid value for ${i.label} (${i.name}): ${JSON.stringify(i.value)} is ${i.reason}.` +
        (i.valid.length > 0 ? ` Valid values include: ${i.valid.join(', ')}.` : ''),
    );
  }
  for (const u of check.unknown) {
    if (skipKeys.has(u)) continue;
    lines.push(`Unknown field: ${u} is not a field Autotask has on this record.`);
  }
  return lines;
}
