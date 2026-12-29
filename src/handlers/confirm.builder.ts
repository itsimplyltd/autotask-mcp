// Draft builders for the confirmation cards (autotask_preview_ticket and
// autotask_preview_time_entry).
//
// A preview resolves everything a person needs to judge a create call before
// it happens - names instead of ids, what Autotask would reject, what looks
// unusual - and writes NOTHING. Every service call in this file is a read.
//
// The draft's `args` are exactly what the create tool will be called with
// (see confirm-payload.ts for the card's side of that contract). The `_card`
// adds display-only material: names, option lists and warnings.

import { CONTACT_IDENTITY_WARNING } from './contact-update.js';
import { AutotaskService } from '../services/autotask.service.js';
import { PicklistCache } from '../services/picklist.cache.js';
import { Logger } from '../utils/logger.js';
import {
  ConfirmKind,
  CREATE_TOOL_FOR_KIND,
  COMPANY_ARG_KEYS,
  CONFIGURATION_ITEM_ARG_KEYS,
  CONTACT_ARG_KEYS,
  EDITABLE_KEYS,
  READ_ONLY_KINDS,
  RECORD_NOUNS,
  isRecordKind,
  TICKET_ARG_KEYS,
  TIME_ENTRY_ARG_KEYS,
  blockingProblems,
  hoursBetween,
  normaliseDateTime,
} from './confirm-payload.js';
import {
  describeFieldCheck,
  RequiredFieldsChecker,
  type FieldCheck,
} from '../utils/required-fields.js';
import { checkEntity, EntityValidationError } from './entity-validation.js';

export const CONFIRM_CARD_RESOURCE_URI = 'ui://autotask/confirm-card.html';

/** Tool `_meta` naming the confirm card (same two key forms as TICKET_CARD_META). */
export const CONFIRM_CARD_META = {
  'ui/resourceUri': CONFIRM_CARD_RESOURCE_URI,
  ui: { resourceUri: CONFIRM_CARD_RESOURCE_URI },
} as const;

/** More than this many hours on one entry draws a warning. */
export const LONG_ENTRY_HOURS = 8;

/** Label of the work-type option that omits billingCodeID. */
export const DEFAULT_WORK_TYPE_NAME = 'Autotask default';

export interface ConfirmOption {
  /** null = leave the field out (Autotask applies its default). */
  id: number | string | null;
  name: string;
}

export interface ConfirmRow {
  label: string;
  value: string;
  /** The payload keys this row displays; the card lists any key no row or input covers. */
  keys: string[];
}

/** Mirror of ConfirmCard in ui/confirm-card.ts - keep in sync. */
export interface ConfirmCard {
  kind: ConfirmKind;
  createTool: string;
  heading: string;
  /** Exactly the arguments the create tool would be called with. */
  args: Record<string, unknown>;
  /** Read-only lookups, by name. Change them in the chat, then preview again. */
  rows: ConfirmRow[];
  warnings: string[];
  /** Things Autotask would reject. Confirm stays disabled until the card clears them. */
  errors: string[];
  options: {
    status?: ConfirmOption[];
    priority?: ConfirmOption[];
    workType?: ConfirmOption[];
  };
  /** Which create argument the work-type dropdown sets. */
  workTypeKey?: 'billingCodeID' | 'category';
  /**
   * Create-argument keys Autotask's field info marks required. The card never
   * offers "Autotask default" (omit the key) for these.
   */
  required: string[];
  /**
   * Missing or invalid fields found from Autotask's own field information, by
   * label and name. Shown at the top of the card; Confirm stays disabled while
   * any remain. Fields the card lets the user edit are left out (the card
   * checks those live).
   */
  fieldProblems?: string[];
}

export interface ConfirmDraft {
  kind: ConfirmKind;
  args: Record<string, unknown>;
  warnings: string[];
  errors: string[];
  /** The shared required-fields check; absent when no checker was supplied. */
  fieldCheck?: FieldCheck;
  _card: ConfirmCard;
}

export interface DraftDeps {
  service: AutotaskService;
  picklists: PicklistCache;
  logger: Logger;
  /** Shared required-fields check (see utils/required-fields.ts). Skipped when absent. */
  requiredFields?: RequiredFieldsChecker;
  /** Injectable clock for the future-date and "today" checks. */
  now?: Date;
}

// ---------------------------------------------------------------------------
// Shared lookups. Each is best-effort: a failed lookup shows the raw id rather
// than failing the preview.
// ---------------------------------------------------------------------------

async function picklistOptions(
  picklists: PicklistCache,
  entity: string,
  field: string,
  logger: Logger,
): Promise<ConfirmOption[]> {
  try {
    const values = await picklists.getPicklistValues(entity, field);
    return values
      .filter((v) => v.isActive !== false)
      .map((v) => ({ id: Number(v.value), name: v.label }))
      .filter((o) => Number.isFinite(o.id as number));
  } catch (error) {
    logger.debug(`Confirm card: picklist ${entity}.${field} unavailable`, error);
    return [];
  }
}

function labelFor(options: ConfirmOption[], id: unknown): string | undefined {
  if (id === undefined || id === null) return undefined;
  return options.find((o) => String(o.id) === String(id))?.name ?? `#${id}`;
}

/**
 * Label of a picklist value, for a card row. Reads the required-fields helper's
 * cached field metadata first (it still lists inactive values), then the picklist
 * cache. undefined when neither knows the value.
 */
export async function pickLabel(deps: DraftDeps, entity: string, field: string, value: unknown): Promise<string | undefined> {
  if (value === undefined || value === null) return undefined;
  const find = (vals: Array<{ value: unknown; label?: string }> | undefined) =>
    vals?.find((v) => String(v.value) === String(value))?.label;
  if (deps.requiredFields) {
    try {
      const fields = await deps.requiredFields.getFields(entity);
      const hit = find(fields.find((x) => x.name === field)?.picklistValues);
      if (hit) return hit;
    } catch (error) {
      deps.logger.debug(`Confirm card: field info ${entity} unavailable`, error);
    }
  }
  try {
    const hit = find(await deps.picklists.getPicklistValues(entity, field));
    if (hit) return hit;
  } catch (error) {
    deps.logger.debug(`Confirm card: picklist ${entity}.${field} unavailable`, error);
  }
  return undefined;
}

export async function safely<T>(fn: () => Promise<T>, logger: Logger, what: string): Promise<T | undefined> {
  try {
    return await fn();
  } catch (error) {
    logger.debug(`Confirm card: ${what} lookup failed`, error);
    return undefined;
  }
}

export function personName(p: { firstName?: string; lastName?: string } | null | undefined): string | undefined {
  if (!p) return undefined;
  const name = [p.firstName, p.lastName].filter(Boolean).join(' ').trim();
  return name || undefined;
}

async function roleNameFor(
  service: AutotaskService,
  resourceID: number,
  roleID: number,
  logger: Logger,
): Promise<string> {
  const roles = await safely(() => service.searchResourceRoles(resourceID), logger, 'role');
  return roles?.find((r) => r.roleID === roleID)?.roleName ?? `Role ${roleID}`;
}

/**
 * Run the shared required-fields check for a draft. Problems are added to
 * `errors` (the preview text); `cardLines` is what the card shows at the top
 * and gates Confirm on, which leaves out fields the card edits itself.
 * An unavailable check adds a warning and nothing else.
 */
export async function applyFieldCheck(
  entity: string,
  payload: Record<string, unknown>,
  deps: DraftDeps,
  opts: {
    /** Only report fields the create tool can set. */
    onlyKeys: readonly string[];
    skipMissing?: readonly string[];
    ignoreKeys?: readonly string[];
    checkUnknown?: boolean;
    /** Keys the card has inputs for. */
    editable: readonly string[];
  },
  warnings: string[],
  errors: string[],
): Promise<{ check?: FieldCheck; cardLines: string[] }> {
  if (!deps.requiredFields) return { cardLines: [] };
  const raw = await deps.requiredFields.check(entity, payload, {
    ...(opts.ignoreKeys && { ignoreKeys: opts.ignoreKeys }),
    ...(opts.checkUnknown !== undefined && { checkUnknown: opts.checkUnknown }),
  });
  if (!raw.checked) {
    if (raw.note) warnings.push(raw.note);
    return { check: raw, cardLines: [] };
  }
  const settable = new Set(opts.onlyKeys);
  const skip = new Set(opts.skipMissing ?? []);
  const check: FieldCheck = {
    ...raw,
    missing: raw.missing.filter((m) => settable.has(m.name) && !skip.has(m.name)),
    invalid: raw.invalid.filter((i) => settable.has(i.name)),
  };
  const lines = describeFieldCheck(check);
  for (const line of lines) if (!errors.includes(line)) errors.unshift(line);
  const cardLines = describeFieldCheck(check, new Set(opts.editable));
  return { check, cardLines };
}

// ---------------------------------------------------------------------------
// Ticket
// ---------------------------------------------------------------------------

const TICKET_PICKLIST_ROWS: Array<[key: string, label: string]> = [
  ['ticketCategory', 'Category'],
  ['ticketType', 'Type'],
  ['issueType', 'Issue type'],
  ['subIssueType', 'Sub-issue type'],
  ['source', 'Source'],
];

/**
 * Draft a ticket create. `payload` is what autotask_create_ticket will send
 * (the writable fields, with the assigned resource's role already filled in).
 */
export async function buildTicketDraft(
  input: Record<string, any>,
  deps: DraftDeps,
): Promise<ConfirmDraft> {
  const { service, picklists, logger } = deps;
  const warnings: string[] = [];

  // What Autotask requires comes from its own field info: a missing picklist
  // field takes the flagged default (and the card shows it); anything else
  // missing, or an unknown custom field, fails the preview.
  const check = await checkEntity('Tickets', input, picklists, logger, { applyDefaults: true, deferToCard: true });
  if (check.problems.length > 0) throw new EntityValidationError(check.problems, 'Tickets');
  const payload = check.args;
  const required = new Set(check.required);
  const withDefault = (key: string, options: ConfirmOption[]): ConfirmOption[] =>
    required.has(key) ? options : [{ id: null, name: DEFAULT_WORK_TYPE_NAME }, ...options];
  const errors = blockingProblems('ticket', payload);
  const fields = await applyFieldCheck('Tickets', payload, deps, {
    onlyKeys: TICKET_ARG_KEYS, checkUnknown: false, editable: EDITABLE_KEYS.ticket,
  }, warnings, errors);

  const [statusOptions, priorityOptions, queueOptions] = await Promise.all([
    picklistOptions(picklists, 'Tickets', 'status', logger),
    picklistOptions(picklists, 'Tickets', 'priority', logger),
    payload.queueID != null ? picklistOptions(picklists, 'Tickets', 'queueID', logger) : Promise.resolve([]),
  ]);

  const rows: ConfirmRow[] = [];

  if (payload.companyID !== undefined && payload.companyID !== null) {
    const company = await safely(() => service.getCompany(payload.companyID), logger, 'company');
    if (company === null) {
      errors.push(`Company ${payload.companyID} was not found.`);
      rows.push({ label: 'Company', value: `ID ${payload.companyID} (not found)`, keys: ['companyID'] });
    } else {
      const name = (company as any)?.companyName;
      rows.push({ label: 'Company', value: name ? String(name) : `ID ${payload.companyID}`, keys: ['companyID'] });
    }
  } else {
    errors.push('A company is required.');
  }

  if (payload.contactID != null) {
    const contact = await safely(() => service.getContact(payload.contactID), logger, 'contact');
    rows.push({ label: 'Contact', value: personName(contact) ?? `ID ${payload.contactID}`, keys: ['contactID'] });
  }

  if (payload.queueID != null) {
    rows.push({ label: 'Queue', value: labelFor(queueOptions, payload.queueID) ?? `ID ${payload.queueID}`, keys: ['queueID'] });
  }

  if (payload.assignedResourceID != null) {
    const resource = await safely(() => service.getResource(payload.assignedResourceID), logger, 'resource');
    rows.push({
      label: 'Assigned resource',
      value: personName(resource as any) ?? `ID ${payload.assignedResourceID}`,
      keys: ['assignedResourceID', 'assignedResourceRoleName'],
    });
    if (payload.assignedResourceRoleID != null) {
      rows.push({
        label: 'Role',
        value: await roleNameFor(service, payload.assignedResourceID, payload.assignedResourceRoleID, logger),
        keys: ['assignedResourceRoleID'],
      });
    }
  }

  for (const [key, label] of TICKET_PICKLIST_ROWS) {
    if (payload[key] == null) continue;
    const options = await picklistOptions(picklists, 'Tickets', key, logger);
    rows.push({ label, value: labelFor(options, payload[key]) ?? String(payload[key]), keys: [key] });
  }
  const plainRows: Array<[string, string]> = [
    ['billingCodeID', 'Work type ID'],
    ['serviceLevelAgreementID', 'SLA ID'],
    ['estimatedHours', 'Estimated hours'],
    ['projectID', 'Project ID'],
    ['contractID', 'Contract ID'],
    ['companyLocationID', 'Company location ID'],
    ['configurationItemID', 'Configuration item ID'],
  ];
  for (const [key, label] of plainRows) {
    if (payload[key] != null) rows.push({ label, value: String(payload[key]), keys: [key] });
  }
  if (Array.isArray(payload.ticketAdditionalContacts) && payload.ticketAdditionalContacts.length > 0) {
    rows.push({
      label: 'Additional contacts',
      value: `Contact IDs: ${payload.ticketAdditionalContacts.join(', ')}`,
      keys: ['ticketAdditionalContacts'],
    });
  }
  if (payload.resolution != null) {
    rows.push({ label: 'Resolution', value: String(payload.resolution), keys: ['resolution'] });
  }
  if (Array.isArray(payload.userDefinedFields) && payload.userDefinedFields.length > 0) {
    rows.push({
      label: 'Custom fields',
      value: payload.userDefinedFields.map((u: any) => `${u?.name} = ${u?.value}`).join('\n'),
      keys: ['userDefinedFields'],
    });
  }

  const args: Record<string, unknown> = { ...payload };
  const card: ConfirmCard = {
    kind: 'ticket',
    createTool: CREATE_TOOL_FOR_KIND.ticket,
    heading: 'Create ticket',
    args,
    rows,
    warnings,
    errors,
    options: {
      status: withDefault('status', statusOptions),
      priority: withDefault('priority', priorityOptions),
    },
    required: check.required,
    ...(fields.cardLines.length > 0 && { fieldProblems: fields.cardLines }),
  };
  return { kind: 'ticket', args, warnings, errors, ...(fields.check && { fieldCheck: fields.check }), _card: card };
}

// ---------------------------------------------------------------------------
// Time entry
// ---------------------------------------------------------------------------

/** YYYY-MM-DD of the latest calendar date that exists anywhere on Earth right now (UTC+14). */
export function latestCalendarDate(now: Date): string {
  return new Date(now.getTime() + 14 * 3_600_000).toISOString().slice(0, 10);
}

export interface TimeEntryWarningInput {
  hoursWorked: number;
  dateWorked: string;
  startDateTime?: string;
  endDateTime?: string;
  resourceID: number;
  ticketID?: number;
  taskID?: number;
  /** Ticket or task already complete. */
  parentComplete: boolean;
  /** The resource's existing entries on the same date, or undefined when they could not be read. */
  existing: Array<Record<string, any>> | undefined;
  now: Date;
}

const sameParent = (a: Record<string, any>, ticketID?: number, taskID?: number): boolean =>
  (a.ticketID ?? undefined) === (ticketID ?? undefined) && (a.taskID ?? undefined) === (taskID ?? undefined);

/**
 * Warnings for a time-entry draft. Thresholds: more than 8 hours; a date after
 * today; a complete ticket or task; an existing entry for the same resource
 * that overlaps the start/end; an existing entry identical in ticket (or
 * task), resource, date and hours - the guard against pressing Confirm twice
 * after a reload.
 *
 * "In the future" means later than the latest calendar date anywhere on Earth,
 * so a same-day entry is never flagged for the user's time zone. Overlap needs
 * start and end on both entries; an hours-only draft is checked for identical
 * entries only.
 */
export function timeEntryWarnings(input: TimeEntryWarningInput): string[] {
  const warnings: string[] = [];

  if (input.hoursWorked > LONG_ENTRY_HOURS) {
    warnings.push(`This entry is ${input.hoursWorked} hours, more than ${LONG_ENTRY_HOURS} hours in one entry. Check it is not a typo.`);
  }
  if (input.dateWorked > latestCalendarDate(input.now)) {
    warnings.push(`The date worked (${input.dateWorked}) is in the future.`);
  }
  if (input.parentComplete) {
    warnings.push(`This ${input.taskID ? 'task' : 'ticket'} is already complete. Time logged now may be refused or reopen work.`);
  }

  if (input.existing === undefined) {
    warnings.push('Existing time entries could not be read, so overlaps and duplicates were not checked.');
    return warnings;
  }

  const identical = input.existing.filter(
    (e) =>
      e.resourceID === input.resourceID &&
      String(e.dateWorked ?? '').slice(0, 10) === input.dateWorked &&
      sameParent(e, input.ticketID, input.taskID) &&
      typeof e.hoursWorked === 'number' &&
      Math.abs(e.hoursWorked - input.hoursWorked) < 0.005,
  );
  if (identical.length > 0) {
    warnings.push(
      `An identical entry already exists (same ${input.taskID ? 'task' : input.ticketID ? 'ticket' : 'Regular Time'}, resource, date and ${input.hoursWorked} hours; time entry ${identical.map((e) => e.id).filter(Boolean).join(', ') || 'found'}). Confirming again would create a duplicate.`,
    );
  }

  if (input.startDateTime && input.endDateTime) {
    const newStart = Date.parse(input.startDateTime);
    const newEnd = Date.parse(input.endDateTime);
    const overlapping = input.existing.filter((e) => {
      if (e.resourceID !== input.resourceID || !e.startDateTime || !e.endDateTime) return false;
      const start = Date.parse(String(e.startDateTime));
      const end = Date.parse(String(e.endDateTime));
      if ([start, end, newStart, newEnd].some(Number.isNaN)) return false;
      return newStart < end && start < newEnd;
    });
    if (overlapping.length > 0) {
      warnings.push(
        `This overlaps an existing entry for the same resource (time entry ${overlapping.map((e) => e.id).filter(Boolean).join(', ') || 'found'}).`,
      );
    }
  }

  return warnings;
}

/**
 * Draft a time-entry create from the create tool's arguments. Throws the same
 * errors the create path would (no resource, ambiguous role, unknown
 * category) so a bad request fails at preview, not at Confirm.
 */
export async function buildTimeEntryDraft(
  a: Record<string, any>,
  deps: DraftDeps,
): Promise<ConfirmDraft> {
  const { service, picklists, logger } = deps;
  const now = deps.now ?? new Date();
  const warnings: string[] = [];

  if (a.projectID !== undefined) {
    throw new Error(`Autotask time entries cannot be logged against a project. Log the time against a task within project ${a.projectID} (taskID), against a ticket (ticketID), or omit both for Regular Time.`);
  }

  // Resource: named, else the caller. The create tool has no default, so the
  // draft must carry the resolved id.
  let resourceID: number | undefined = a.resourceID;
  if (resourceID === undefined && a.resourceName) {
    const found = await service.resolveResourceByName(a.resourceName);
    if (!found) throw new Error(`No resource found matching "${a.resourceName}"`);
    resourceID = found.id;
  }
  if (resourceID === undefined) {
    resourceID = await service.resolveCallerResourceId();
  }
  if (resourceID === undefined) {
    throw new Error('Cannot tell who is logging this time. Provide resourceName (e.g. "Alex Example") or resourceID.');
  }

  // Parent.
  const isRegularTime = !a.ticketID && !a.taskID;
  let parent: Record<string, any> | null = null;
  if (a.ticketID) {
    parent = (await service.getTicket(a.ticketID)) as Record<string, any> | null;
    if (parent === null) throw new Error(`No Ticket found matching "${a.ticketID}"`);
  } else if (a.taskID) {
    parent = (await service.getTask(a.taskID)) as Record<string, any> | null;
    if (parent === null) throw new Error(`No Task found matching "${a.taskID}"`);
  }

  // Date and hours.
  a = { ...a };
  const givenStart = a.startDateTime ? String(a.startDateTime).trim() : undefined;
  for (const key of ['startDateTime', 'endDateTime'] as const) {
    if (a[key]) a[key] = normaliseDateTime(String(a[key]), key);
  }
  if (!a.dateWorked && givenStart) {
    // A UTC start can fall on the day before the local date worked.
    if (/z$/i.test(givenStart)) {
      throw new Error('Provide dateWorked (YYYY-MM-DD): it cannot be taken from a startDateTime in UTC.');
    }
    a.dateWorked = givenStart.slice(0, 10);
  }
  let hoursWorked: number | undefined = a.hoursWorked;
  if (hoursWorked === undefined && a.startDateTime && a.endDateTime) {
    hoursWorked = hoursBetween(a.startDateTime, a.endDateTime);
    if (hoursWorked === undefined) {
      throw new Error('endDateTime must be later than startDateTime.');
    }
  }
  if (hoursWorked === undefined) {
    throw new Error('Provide hoursWorked, or both startDateTime and endDateTime so the hours can be worked out.');
  }
  const dateWorked: string | undefined = a.dateWorked;
  if (!dateWorked) {
    throw new Error('Provide dateWorked (YYYY-MM-DD), or a startDateTime to take the date from.');
  }

  const args: Record<string, unknown> = {};
  const rows: ConfirmRow[] = [];
  const options: ConfirmCard['options'] = {};
  let workTypeKey: ConfirmCard['workTypeKey'];

  if (a.ticketID) args.ticketID = a.ticketID;
  if (a.taskID) args.taskID = a.taskID;
  args.resourceID = resourceID;

  const resource = await safely(() => service.getResource(resourceID as number), logger, 'resource');
  rows.push({ label: 'Resource', value: personName(resource as any) ?? `ID ${resourceID}`, keys: ['resourceID'] });

  if (parent) {
    const kind = a.taskID ? 'Task' : 'Ticket';
    const number = parent.ticketNumber ?? parent.taskNumber ?? parent.id;
    const title = parent.title ?? parent.name;
    rows.push({ label: kind, value: [number, title].filter(Boolean).join(' - '), keys: [a.taskID ? 'taskID' : 'ticketID'] });

    // Role: named; else the parent's assigned role when assigned to this same
    // resource; else the resource's own only role. Mirrors the create path.
    let roleID: number = a.roleID;
    if (!roleID) {
      if (a.roleName) {
        roleID = await service.resolveRoleForResource(resourceID, a.roleName);
      } else if (parent.assignedResourceRoleID != null && parent.assignedResourceID === resourceID) {
        roleID = parent.assignedResourceRoleID;
      } else {
        roleID = await service.resolveRoleForResource(resourceID);
      }
    }
    args.roleID = roleID;
    rows.push({ label: 'Role', value: await roleNameFor(service, resourceID, roleID, logger), keys: ['roleID', 'roleName'] });

    // Work type: a BillingCodes id, or Autotask's default when omitted.
    const codes = (await safely(() => service.getWorkTypeBillingCodes(), logger, 'work types')) ?? [];
    options.workType = codes.map((c) => ({ id: c.id, name: c.name }));
    workTypeKey = 'billingCodeID';
    if (a.billingCodeID !== undefined && a.billingCodeID !== null) {
      args.billingCodeID = a.billingCodeID;
      const match = codes.find((c) => c.id === a.billingCodeID);
      if (!match && codes.length > 0) {
        warnings.push(`Work type ${a.billingCodeID} is not one of the active work types.`);
      }
      rows.push({ label: 'Work type', value: match?.name ?? `#${a.billingCodeID}`, keys: ['billingCodeID'] });
    } else {
      rows.push({ label: 'Work type', value: DEFAULT_WORK_TYPE_NAME, keys: ['billingCodeID'] });
    }
  } else {
    // Regular Time: the work type is the internal billing code, by name.
    workTypeKey = 'category';
    const names = (await safely(() => service.getInternalBillingCodeNames(), logger, 'categories')) ?? [];
    options.workType = names.map((n) => ({ id: n, name: n }));
    if (a.billingCodeID !== undefined) {
      warnings.push('billingCodeID does not apply to Regular Time and was ignored; the category is the work type.');
    }
    if (a.category) {
      const canonical = names.find((n) => n.toLowerCase() === String(a.category).trim().toLowerCase());
      if (!canonical && names.length > 0) {
        throw new Error(`No category found matching "${a.category}". Available categories: ${names.join(', ')}`);
      }
      args.category = canonical ?? a.category;
      rows.push({ label: 'Category', value: String(args.category), keys: ['category'] });
    }
    // roleID is ignored for Regular Time, as on the create path.
  }

  args.dateWorked = dateWorked;
  if (a.startDateTime) args.startDateTime = a.startDateTime;
  if (a.endDateTime) args.endDateTime = a.endDateTime;
  args.hoursWorked = hoursWorked;
  args.summaryNotes = a.summaryNotes ?? '';
  if (a.internalNotes) args.internalNotes = a.internalNotes;

  // Required fields from Autotask's field info (see buildTicketDraft).
  const check = await checkEntity('TimeEntries', args, picklists, logger, { applyDefaults: true, deferToCard: true });
  if (check.problems.length > 0) throw new EntityValidationError(check.problems, 'TimeEntries');
  Object.assign(args, check.args);
  // "Autotask default" (omit billingCodeID) only where Autotask does not require a work type.
  if (!isRegularTime && options.workType && !check.required.includes('billingCodeID')) {
    options.workType = [{ id: null, name: DEFAULT_WORK_TYPE_NAME }, ...options.workType];
  }

  const errors = blockingProblems('timeEntry', args);
  const fields = await applyFieldCheck('TimeEntries', args, deps, {
    // ticketID/taskID are conditional, and the work type differs by kind: checkEntity handles those.
    onlyKeys: TIME_ENTRY_ARG_KEYS, skipMissing: ['ticketID', 'taskID', 'billingCodeID', 'roleID'], checkUnknown: false,
    editable: EDITABLE_KEYS.timeEntry,
  }, warnings, errors);

  const parentComplete =
    !!parent && (!!parent.completedDate || !!parent.completedDateTime || (await statusIsComplete(parent, picklists, logger)));
  const existing = await safely(
    () => service.searchTimeEntries({ resourceId: resourceID, dateWorkedAfter: dateWorked, dateWorkedBefore: dateWorked, pageSize: 200 } as any),
    logger,
    'existing time entries',
  );
  warnings.push(
    ...timeEntryWarnings({
      hoursWorked,
      dateWorked,
      startDateTime: a.startDateTime,
      endDateTime: a.endDateTime,
      resourceID,
      ticketID: a.ticketID,
      taskID: a.taskID,
      parentComplete,
      existing: existing as Array<Record<string, any>> | undefined,
      now,
    }),
  );

  const card: ConfirmCard = {
    kind: 'timeEntry',
    createTool: CREATE_TOOL_FOR_KIND.timeEntry,
    heading: isRegularTime ? 'Log Regular Time' : 'Log time entry',
    args,
    rows,
    warnings,
    errors,
    options,
    workTypeKey,
    required: check.required,
    ...(fields.cardLines.length > 0 && { fieldProblems: fields.cardLines }),
  };
  return { kind: 'timeEntry', args, warnings, errors, ...(fields.check && { fieldCheck: fields.check }), _card: card };
}

async function statusIsComplete(
  parent: Record<string, any>,
  picklists: PicklistCache,
  logger: Logger,
): Promise<boolean> {
  if (parent.status == null) return false;
  const options = await picklistOptions(picklists, parent.ticketNumber ? 'Tickets' : 'Tasks', 'status', logger);
  return /^complete/i.test(options.find((o) => String(o.id) === String(parent.status))?.name ?? '');
}

// ---------------------------------------------------------------------------
// Company, contact and configuration item. These cards are read-only: the user
// changes a value in the chat and previews again. Every one runs the shared
// required-fields check and looks for an existing record that would duplicate it.
// ---------------------------------------------------------------------------

export const pickKeys = (input: Record<string, any>, keys: readonly string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (input[k] !== undefined && input[k] !== null) out[k] = input[k];
  return out;
};

const norm = (v: unknown): string => String(v ?? '').trim().toLowerCase();

export function finishReadOnlyDraft(
  kind: ConfirmKind,
  heading: string,
  args: Record<string, unknown>,
  rows: ConfirmRow[],
  warnings: string[],
  errors: string[],
  fields: { check?: FieldCheck; cardLines: string[] },
): ConfirmDraft {
  const card: ConfirmCard = {
    kind,
    createTool: CREATE_TOOL_FOR_KIND[kind],
    heading,
    args,
    rows,
    warnings,
    errors,
    options: {},
    required: fields.check?.missing.map((m) => m.name) ?? [],
    ...(fields.cardLines.length > 0 && { fieldProblems: fields.cardLines }),
  };
  return { kind, args, warnings, errors, ...(fields.check && { fieldCheck: fields.check }), _card: card };
}

/** Draft a company create. */
export async function buildCompanyDraft(input: Record<string, any>, deps: DraftDeps): Promise<ConfirmDraft> {
  const { service, picklists, logger } = deps;
  const args = pickKeys(input, COMPANY_ARG_KEYS);
  const warnings: string[] = [];
  const errors = blockingProblems('company', args);
  const fields = await applyFieldCheck('Companies', args, deps, {
    onlyKeys: COMPANY_ARG_KEYS, editable: EDITABLE_KEYS.company,
  }, warnings, errors);

  const rows: ConfirmRow[] = [];
  if (args.companyName !== undefined) rows.push({ label: 'Name', value: String(args.companyName), keys: ['companyName'] });
  if (args.companyType !== undefined) {
    const types = await picklistOptions(picklists, 'Companies', 'companyType', logger);
    rows.push({ label: 'Type', value: labelFor(types, args.companyType) ?? String(args.companyType), keys: ['companyType'] });
  }
  if (args.phone !== undefined) rows.push({ label: 'Phone', value: String(args.phone), keys: ['phone'] });
  const address = ['address1', 'city', 'state', 'postalCode'].map((k) => args[k]).filter((v) => v !== undefined && v !== '');
  if (address.length > 0) rows.push({ label: 'Address', value: address.join(', '), keys: ['address1', 'city', 'state', 'postalCode'] });
  if (args.ownerResourceID != null) {
    const owner = await safely(() => service.getResource(args.ownerResourceID as number), logger, 'owner');
    rows.push({ label: 'Owner', value: personName(owner as any) ?? `ID ${args.ownerResourceID}`, keys: ['ownerResourceID'] });
  }
  if (args.isActive !== undefined) rows.push({ label: 'Active', value: args.isActive ? 'Yes' : 'No', keys: ['isActive'] });

  if (typeof args.companyName === 'string' && args.companyName.trim() !== '') {
    const found = await safely(() => service.searchCompanies({ searchTerm: args.companyName as string, pageSize: 50 }), logger, 'duplicate company');
    if (found === undefined) {
      warnings.push('Existing companies could not be read, so duplicates were not checked.');
    } else {
      const same = found.filter((c: any) => norm(c.companyName) === norm(args.companyName));
      if (same.length > 0) {
        warnings.push(
          `A company with this exact name already exists (company ${same.map((c: any) => c.id).join(', ')}). Confirming would create a duplicate.`,
        );
      }
    }
  }
  return finishReadOnlyDraft('company', 'Create company', args, rows, warnings, errors, fields);
}

/** Draft a contact create. */
export async function buildContactDraft(input: Record<string, any>, deps: DraftDeps): Promise<ConfirmDraft> {
  const { service, logger } = deps;
  const args = pickKeys(input, CONTACT_ARG_KEYS);
  const warnings: string[] = [];
  const errors = blockingProblems('contact', args);
  const fields = await applyFieldCheck('Contacts', args, deps, {
    onlyKeys: CONTACT_ARG_KEYS, editable: EDITABLE_KEYS.contact,
  }, warnings, errors);

  const rows: ConfirmRow[] = [];
  if (args.companyID !== undefined) {
    const company = await safely(() => service.getCompany(args.companyID as number), logger, 'company');
    if (company === null) {
      errors.push(`Company ${args.companyID} was not found.`);
      rows.push({ label: 'Company', value: `ID ${args.companyID} (not found)`, keys: ['companyID'] });
    } else {
      const name = (company as any)?.companyName;
      rows.push({ label: 'Company', value: name ? String(name) : `ID ${args.companyID}`, keys: ['companyID'] });
    }
  }
  const name = personName(args as any);
  if (name) rows.push({ label: 'Name', value: name, keys: ['firstName', 'lastName'] });
  if (args.emailAddress !== undefined) rows.push({ label: 'Email', value: String(args.emailAddress), keys: ['emailAddress'] });
  if (args.phone !== undefined) rows.push({ label: 'Phone', value: String(args.phone), keys: ['phone'] });
  if (args.title !== undefined) rows.push({ label: 'Job title', value: String(args.title), keys: ['title'] });

  if ([args.emailAddress, args.phone].some((v) => typeof v === 'string' && v.trim() !== '')) warnings.push(CONTACT_IDENTITY_WARNING);

  if (args.companyID !== undefined && typeof args.emailAddress === 'string' && args.emailAddress.trim() !== '') {
    const found = await safely(
      () => service.searchContacts({ companyID: args.companyID as number, searchTerm: args.emailAddress as string, pageSize: 50 }),
      logger,
      'duplicate contact',
    );
    if (found === undefined) {
      warnings.push('Existing contacts could not be read, so duplicates were not checked.');
    } else {
      const same = found.filter((c: any) => norm(c.emailAddress) === norm(args.emailAddress));
      if (same.length > 0) {
        warnings.push(
          `A contact with this email address already exists in this company (contact ${same.map((c: any) => c.id).join(', ')}). Confirming would create a duplicate.`,
        );
      }
    }
  }
  return finishReadOnlyDraft('contact', 'Create contact', args, rows, warnings, errors, fields);
}

/** Draft a configuration item create. */
export async function buildConfigurationItemDraft(input: Record<string, any>, deps: DraftDeps): Promise<ConfirmDraft> {
  const { service, logger } = deps;
  const args = pickKeys(input, CONFIGURATION_ITEM_ARG_KEYS);
  if (args.isActive === undefined) args.isActive = true;
  const warnings: string[] = [];
  const errors = blockingProblems('configurationItem', args);
  // allowDuplicateSerial is this tool's own switch, not an Autotask field.
  const fields = await applyFieldCheck('ConfigurationItems', args, deps, {
    onlyKeys: CONFIGURATION_ITEM_ARG_KEYS, ignoreKeys: ['allowDuplicateSerial'], editable: EDITABLE_KEYS.configurationItem,
  }, warnings, errors);

  const rows: ConfirmRow[] = [];
  if (args.companyID !== undefined) {
    const company = await safely(() => service.getCompany(args.companyID as number), logger, 'company');
    if (company === null) {
      errors.push(`Company ${args.companyID} was not found.`);
      rows.push({ label: 'Company', value: `ID ${args.companyID} (not found)`, keys: ['companyID'] });
    } else {
      const name = (company as any)?.companyName;
      rows.push({ label: 'Company', value: name ? String(name) : `ID ${args.companyID}`, keys: ['companyID'] });
    }
  }
  if (args.productID !== undefined) {
    const product = await safely(() => service.getProduct(args.productID as number), logger, 'product');
    if (product === null) {
      errors.push(`Product ${args.productID} was not found.`);
      rows.push({ label: 'Product', value: `ID ${args.productID} (not found)`, keys: ['productID'] });
    } else {
      const name = (product as any)?.name;
      rows.push({ label: 'Product', value: name ? String(name) : `ID ${args.productID}`, keys: ['productID'] });
    }
  }
  if (args.referenceTitle !== undefined) rows.push({ label: 'Reference title', value: String(args.referenceTitle), keys: ['referenceTitle'] });
  if (args.configurationItemType !== undefined) {
    const label = await pickLabel(deps, 'ConfigurationItems', 'configurationItemType', args.configurationItemType);
    rows.push({ label: 'Type', value: label ? `${label} (${args.configurationItemType})` : `#${args.configurationItemType}`, keys: ['configurationItemType'] });
  }
  if (args.configurationItemCategoryID !== undefined) {
    const label = await pickLabel(deps, 'ConfigurationItems', 'configurationItemCategoryID', args.configurationItemCategoryID);
    rows.push({ label: 'Category', value: label ?? `#${args.configurationItemCategoryID}`, keys: ['configurationItemCategoryID'] });
  }
  if (args.companyLocationID !== undefined) {
    const location = await safely(() => service.getCompanyLocation(args.companyLocationID as number), logger, 'location');
    rows.push({ label: 'Location', value: location?.name ? String(location.name) : `#${args.companyLocationID}`, keys: ['companyLocationID'] });
  }
  const plainRows: Array<[string, string]> = [
    ['serialNumber', 'Serial number'],
    ['referenceNumber', 'Reference number'],
    ['installDate', 'Install date'],
    ['warrantyExpirationDate', 'Warranty expires'],
    ['notes', 'Notes'],
  ];
  for (const [key, label] of plainRows) {
    if (args[key] !== undefined) rows.push({ label, value: String(args[key]), keys: [key] });
  }
  rows.push({ label: 'Active', value: args.isActive ? 'Yes' : 'No', keys: ['isActive'] });

  if (args.companyID !== undefined && typeof args.serialNumber === 'string' && args.serialNumber.trim() !== '') {
    const found = await safely(
      () => service.searchConfigurationItems({ companyID: args.companyID, serialNumber: args.serialNumber, isActive: true, pageSize: 25 } as any),
      logger,
      'duplicate serial',
    );
    if (found === undefined) {
      warnings.push('Existing configuration items could not be read, so duplicate serial numbers were not checked.');
    } else {
      const same = found.filter((c: any) => norm(c.serialNumber) === norm(args.serialNumber));
      if (same.length > 0) {
        warnings.push(
          `An active configuration item with this serial number already exists for this company (configuration item ${same.map((c: any) => c.id).join(', ')}). ` +
            (args.allowDuplicateSerial === true
              ? 'allowDuplicateSerial is true, so it will be created anyway.'
              : 'Confirming will be refused unless allowDuplicateSerial is true.'),
        );
      }
    }
  }
  return finishReadOnlyDraft('configurationItem', 'Create configuration item', args, rows, warnings, errors, fields);
}

// ---------------------------------------------------------------------------
// Plain-text summary for hosts that do not render the card.
// ---------------------------------------------------------------------------

/**
 * The model-facing text of a preview: the draft in words, warnings, and the
 * instruction to ask before creating. The caller wraps it with
 * markUntrustedContent, because names and titles come from Autotask.
 */
export function formatPreviewText(draft: ConfirmDraft): string {
  const card = draft._card;
  const lines: string[] = [];
  const fieldLines = describeFieldCheck(draft.fieldCheck);
  lines.push(`PREVIEW ONLY - nothing has been created. ${card.heading}:`);
  if (fieldLines.length > 0) {
    lines.push(
      '',
      `CONFIRM WILL FAIL: Autotask would reject this ${isRecordKind(draft.kind) ? RECORD_NOUNS[draft.kind] : draft.kind === 'timeEntry' ? 'time entry' : draft.kind === 'configurationItem' ? 'configuration item' : draft.kind} until these are fixed:`,
    );
    for (const l of fieldLines) lines.push(`- ${l}`);
    lines.push('');
  }
  for (const row of card.rows) lines.push(`${row.label}: ${row.value}`);

  const a = draft.args;
  if (READ_ONLY_KINDS.includes(draft.kind)) {
    const shown = new Set(card.rows.flatMap((r) => r.keys));
    for (const [k, v] of Object.entries(a)) if (!shown.has(k)) lines.push(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
  } else if (draft.kind === 'ticket') {
    lines.push(`Title: ${a.title ?? '(none)'}`);
    lines.push(`Description: ${a.description ?? '(none)'}`);
    lines.push(`Status: ${labelFor(card.options.status ?? [], a.status) ?? DEFAULT_WORK_TYPE_NAME}`);
    lines.push(`Priority: ${labelFor(card.options.priority ?? [], a.priority) ?? DEFAULT_WORK_TYPE_NAME}`);
    lines.push(`Due: ${a.dueDateTime ?? '(not set)'}`);
  } else {
    lines.push(`Date worked: ${a.dateWorked}`);
    lines.push(`Hours: ${a.hoursWorked}`);
    if (a.startDateTime && a.endDateTime) lines.push(`Start/end: ${a.startDateTime} to ${a.endDateTime}`);
    lines.push(`Summary notes: ${a.summaryNotes === '' ? '(empty)' : a.summaryNotes}`);
    if (a.internalNotes) lines.push(`Internal notes: ${a.internalNotes}`);
  }

  const otherErrors = draft.errors.filter((e) => !fieldLines.includes(e));
  if (otherErrors.length > 0) {
    lines.push('', 'Autotask would reject this as it stands:');
    for (const e of otherErrors) lines.push(`- ${e}`);
  }
  if (draft.warnings.length > 0) {
    lines.push('', 'Warnings:');
    for (const w of draft.warnings) lines.push(`- ${w}`);
  }

  lines.push('', 'Arguments the create call would send (JSON):', JSON.stringify(draft.args));
  lines.push(
    '',
    `Show this draft to the user and ask them to confirm before calling ${card.createTool}. If a confirmation card is displayed, they confirm on the card, so do not call ${card.createTool} yourself. Do not call it until they say yes.`,
  );
  return lines.join('\n');
}
