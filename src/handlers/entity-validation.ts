// Required-field and custom-field (UDF) checks for the two confirm-card
// entities, shared by the preview tools and the create tools.
//
// Autotask's own field info says what is required (`isRequired`) and what a
// picklist's default is (`isDefaultValue`); its UDF definitions say which
// custom fields exist. Nothing here is hard-coded per tenant: a field is
// required because the tenant's Autotask says so. A preview applies picklist
// defaults into the draft (so the card shows what will be created); a create
// call never fills anything in, it only refuses what Autotask would reject,
// with a message that names every problem at once instead of an HTTP 500.
//
// Lookups come from PicklistCache (cached; fields and UDF definitions are
// fetched concurrently, at most two requests). A failed lookup skips that
// half of the check rather than blocking the call: Autotask still validates.

import type { FieldInfo, PicklistValue, UdfDefinition } from '../services/picklist.cache.js';
import { Logger } from '../utils/logger.js';
import { TICKET_ARG_KEYS, TIME_ENTRY_ARG_KEYS } from './confirm-payload.js';
import { humaniseFieldName } from '../utils/required-fields.js';

export type ValidatedEntity = 'Tickets' | 'TimeEntries';

export interface EntityMetaSource {
  getFields(entityType: string): Promise<FieldInfo[]>;
  getUdfDefinitions(entityType: string): Promise<UdfDefinition[]>;
}

export interface AppliedDefault {
  key: string;
  label: string;
  value: number | string;
}

export interface EntityCheck {
  /** The args with picklist defaults applied and UDF names in Autotask's spelling. */
  args: Record<string, any>;
  /** Argument keys Autotask requires of this record; the card never offers "Autotask default" for them. */
  required: string[];
  applied: AppliedDefault[];
  problems: string[];
}

export interface CheckOptions {
  /** Preview: fill a missing picklist field from Autotask's flagged default. */
  applyDefaults: boolean;
  /**
   * Preview: leave fields the card already checks and lets the user fix
   * (title, due date, ...) to the card's own error list instead of failing.
   */
  deferToCard: boolean;
}

const PREVIEW_TOOL: Record<ValidatedEntity, string> = {
  Tickets: 'autotask_preview_ticket',
  TimeEntries: 'autotask_preview_time_entry',
};
const NOUN: Record<ValidatedEntity, string> = { Tickets: 'ticket', TimeEntries: 'time entry' };

/** Fields the card's own error list (blockingProblems) already covers, so a preview can show them rather than fail. */
const CARD_CHECKED: Record<ValidatedEntity, ReadonlySet<string>> = {
  Tickets: new Set(['companyID', 'title', 'description', 'dueDateTime']),
  TimeEntries: new Set(['dateWorked', 'hoursWorked', 'resourceID', 'roleID', 'category', 'internalBillingCodeID']),
};

const MAX_LISTED = 25;

/** Thrown with a message naming every problem; callTool turns it into an error result. */
export class EntityValidationError extends Error {
  constructor(public readonly problems: string[], entity: ValidatedEntity) {
    super(
      `Autotask would reject this ${NOUN[entity]} as it stands:\n` +
        problems.map((p) => `- ${p}`).join('\n') +
        `\nAsk the user for the missing or correct values, then call ${PREVIEW_TOOL[entity]} again.`,
    );
    this.name = 'EntityValidationError';
  }
}

function isMissing(key: string, v: unknown): boolean {
  if (v === undefined || v === null) return true;
  return typeof v === 'string' && v.trim() === '' && key !== 'summaryNotes' && key !== 'internalNotes';
}

/** The argument keys that can carry a given Autotask field; empty when this tool cannot set it. */
function argKeysFor(entity: ValidatedEntity, fieldName: string, args: Record<string, any>): string[] {
  if (entity === 'Tickets') {
    return TICKET_ARG_KEYS.includes(fieldName) ? [fieldName] : [];
  }
  // Time entries: ticketID/taskID are conditional (one of them, or neither for
  // Regular Time), and the work type differs by kind.
  const isRegularTime = args.ticketID == null && args.taskID == null;
  if (fieldName === 'ticketID' || fieldName === 'taskID') return [];
  if (fieldName === 'internalBillingCodeID') return isRegularTime ? ['internalBillingCodeID', 'category'] : [];
  if (isRegularTime && (fieldName === 'roleID' || fieldName === 'billingCodeID')) return [];
  return TIME_ENTRY_ARG_KEYS.includes(fieldName) ? [fieldName] : [];
}

function activeValues(field: FieldInfo): PicklistValue[] {
  return (field.picklistValues ?? []).filter((v) => v.isActive !== false);
}

function listValues(values: PicklistValue[]): string {
  const shown = values.slice(0, MAX_LISTED).map((v) => `${v.value} = ${v.label}`);
  return shown.join(', ') + (values.length > MAX_LISTED ? `, and ${values.length - MAX_LISTED} more` : '');
}

function defaultOf(field: FieldInfo): PicklistValue | undefined {
  if (!field.isPickList || field.picklistParentValueField) return undefined;
  const defaults = activeValues(field).filter((v) => v.isDefaultValue === true);
  return defaults.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))[0];
}

function checkUdfs(
  defs: UdfDefinition[],
  args: Record<string, any>,
  problems: string[],
): Array<Record<string, unknown>> | undefined {
  const active = defs.filter((d) => d.isActive);
  const byName = new Map(active.map((d) => [d.name.trim().toLowerCase(), d]));
  const provided: Array<{ name?: unknown; value?: unknown }> = Array.isArray(args.userDefinedFields)
    ? args.userDefinedFields
    : [];

  const unknown: string[] = [];
  const canonical: Array<Record<string, unknown>> = [];
  for (const entry of provided) {
    const name = typeof entry?.name === 'string' ? entry.name : '';
    const def = byName.get(name.trim().toLowerCase());
    if (!def) {
      unknown.push(name || '(no name)');
      continue;
    }
    canonical.push({ ...entry, name: def.name });
  }
  if (unknown.length > 0) {
    const valid = active.map((d) => d.name);
    problems.push(
      `Unknown custom field${unknown.length > 1 ? 's' : ''}: ${unknown.map((n) => `"${n}"`).join(', ')}. ` +
        (valid.length > 0
          ? `Valid custom fields for tickets: ${valid.slice(0, MAX_LISTED).join(', ')}${valid.length > MAX_LISTED ? `, and ${valid.length - MAX_LISTED} more` : ''}.`
          : 'This Autotask has no active custom fields on tickets.'),
    );
  }
  for (const def of active) {
    if (!def.isRequired) continue;
    const have = canonical.find((c) => c.name === def.name);
    if (!have || have.value === undefined || have.value === null || String(have.value).trim() === '') {
      problems.push(
        `Custom field "${def.name}" is required. Supply it in userDefinedFields as { name: "${def.name}", value: ... }.`,
      );
    }
  }
  return provided.length > 0 ? canonical : undefined;
}

/**
 * Check a draft's args against Autotask's field info and UDF definitions.
 * Never throws for a failed lookup (that half is skipped).
 */
export async function checkEntity(
  entity: ValidatedEntity,
  inputArgs: Record<string, any>,
  meta: EntityMetaSource,
  logger: Logger,
  opts: CheckOptions,
): Promise<EntityCheck> {
  const args: Record<string, any> = { ...inputArgs };
  const problems: string[] = [];
  const applied: AppliedDefault[] = [];
  const required = new Set<string>();

  const attempt = async <T>(what: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (error) {
      logger.warn(
        `Entity validation: ${what} for ${entity} unavailable, skipping that check: ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  };
  const [fields, udfDefs] = await Promise.all([
    attempt('field info', () => meta.getFields(entity)),
    entity === 'Tickets'
      ? attempt('UDF definitions', () => meta.getUdfDefinitions(entity))
      : Promise.resolve(undefined),
  ]);

  for (const field of fields ?? []) {
    if (!field.isRequired || field.isReadOnly || field.name === 'id') continue;
    const keys = argKeysFor(entity, field.name, args);
    if (keys.length === 0) continue;
    const key = keys[0] as string;
    keys.forEach((k) => required.add(k));

    const satisfied =
      keys.some((k) => !isMissing(k, args[k])) ||
      // A ticket category can supply the due date, as blockingProblems accepts.
      (entity === 'Tickets' && key === 'dueDateTime' && !isMissing('ticketCategory', args.ticketCategory));
    if (satisfied) continue;

    const def = defaultOf(field);
    if (opts.applyDefaults && def) {
      const n = Number(def.value);
      const value = Number.isFinite(n) && def.value.trim() !== '' ? n : def.value;
      args[key] = value;
      applied.push({ key, label: def.label, value });
      continue;
    }
    if (opts.deferToCard && CARD_CHECKED[entity].has(key)) continue;

    const values = field.isPickList ? activeValues(field) : [];
    const label = typeof field.label === 'string' && field.label.trim() ? field.label : humaniseFieldName(field.name);
    let line = `Missing required field "${key}" (${label}).`;
    if (values.length > 0) line += ` Valid values: ${listValues(values)}.`;
    if (!opts.applyDefaults && def) {
      line += ` Autotask's default is ${def.label} (${def.value}); preview first to have it applied and shown.`;
    } else if (field.isPickList && !def) {
      line += ' Autotask has no default for it, so the user must choose.';
    }
    problems.push(line);
  }

  if (udfDefs) {
    const canonical = checkUdfs(udfDefs, args, problems);
    if (canonical) args.userDefinedFields = canonical;
  }

  return { args, required: [...required], applied, problems };
}

/** Create-tool guard: throws EntityValidationError before any POST. Returns the args to send. */
export async function assertEntityValid(
  entity: ValidatedEntity,
  args: Record<string, any>,
  meta: EntityMetaSource,
  logger: Logger,
): Promise<Record<string, any>> {
  const check = await checkEntity(entity, args, meta, logger, { applyDefaults: false, deferToCard: false });
  if (check.problems.length > 0) throw new EntityValidationError(check.problems, entity);
  return check.args;
}
