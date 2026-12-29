// Pure helpers shared by the server (preview tools) and the confirm card
// (ui/confirm-card.ts). No imports and no DOM access: the card bundles this
// file, and the tests exercise it directly.
//
// THE RULE THIS FILE EXISTS FOR: Confirm sends only the create tool's own
// arguments. Anything display-only (names, option lists, warnings) stays on
// the card. A gateway's shape check refuses unknown keys, so a stray key would
// make Confirm fail, and a missing key would silently write the wrong record.

/** The kinds whose card is built by the shared record-preview builder (record-previews.ts). */
export type RecordKind =
  | 'opportunity' | 'quote' | 'quoteItem' | 'project' | 'phase' | 'task' | 'contract'
  | 'contractService' | 'serviceCall' | 'expenseReport' | 'expenseItem' | 'ticketCharge';

export type ConfirmKind = 'ticket' | 'timeEntry' | 'company' | 'contact' | 'configurationItem' | RecordKind;

export const CREATE_TOOL_FOR_KIND: Record<ConfirmKind, string> = {
  ticket: 'autotask_create_ticket',
  timeEntry: 'autotask_create_time_entry',
  company: 'autotask_create_company',
  contact: 'autotask_create_contact',
  configurationItem: 'autotask_create_configuration_item',
  opportunity: 'autotask_create_opportunity',
  quote: 'autotask_create_quote',
  quoteItem: 'autotask_create_quote_item',
  project: 'autotask_create_project',
  phase: 'autotask_create_phase',
  task: 'autotask_create_task',
  contract: 'autotask_create_contract',
  contractService: 'autotask_create_contract_service',
  serviceCall: 'autotask_create_service_call',
  expenseReport: 'autotask_create_expense_report',
  expenseItem: 'autotask_create_expense_item',
  ticketCharge: 'autotask_create_ticket_charge',
};

/** The preview tool for each record kind. */
export const PREVIEW_TOOL_FOR_KIND: Record<RecordKind, string> = {
  opportunity: 'autotask_preview_opportunity',
  quote: 'autotask_preview_quote',
  quoteItem: 'autotask_preview_quote_item',
  project: 'autotask_preview_project',
  phase: 'autotask_preview_phase',
  task: 'autotask_preview_task',
  contract: 'autotask_preview_contract',
  contractService: 'autotask_preview_contract_service',
  serviceCall: 'autotask_preview_service_call',
  expenseReport: 'autotask_preview_expense_report',
  expenseItem: 'autotask_preview_expense_item',
  ticketCharge: 'autotask_preview_ticket_charge',
};

/** Every argument each record create tool accepts. Kept in step with the schemas by a test. */
export const RECORD_ARG_KEYS: Record<RecordKind, readonly string[]> = {
  opportunity: [
    'title', 'companyID', 'ownerResourceId', 'status', 'stage', 'projectedCloseDate', 'startDate', 'probability',
    'amount', 'cost', 'useQuoteTotals', 'totalAmountMonths', 'contactId', 'description', 'opportunityCategoryID',
  ],
  quote: ['name', 'description', 'companyID', 'contactId', 'opportunityId', 'effectiveDate', 'expirationDate'],
  quoteItem: [
    'quoteId', 'name', 'description', 'quantity', 'unitPrice', 'unitCost', 'unitDiscount', 'lineDiscount',
    'percentageDiscount', 'isOptional', 'serviceID', 'productID', 'serviceBundleID', 'sortOrderID', 'quoteItemType',
    'periodType',
  ],
  project: [
    'companyID', 'projectName', 'description', 'status', 'startDate', 'endDate', 'projectLeadResourceID',
    'estimatedHours', 'projectType',
  ],
  phase: ['projectID', 'title', 'description', 'startDate', 'dueDate', 'estimatedHours'],
  task: [
    'projectID', 'title', 'description', 'status', 'assignedResourceID', 'estimatedHours', 'taskType',
    'startDateTime', 'endDateTime', 'assignedResourceRoleID', 'billingCodeID', 'departmentID', 'isTaskBillable', 'phaseID',
  ],
  contract: [
    'companyID', 'contractName', 'contractType', 'contractCategory', 'startDate', 'endDate', 'contactID',
    'contractNumber', 'contractPeriodType', 'description', 'estimatedCost', 'estimatedHours', 'estimatedRevenue',
    'setupFee', 'overageBillingRate', 'serviceLevelAgreementID', 'purchaseOrderNumber', 'opportunityID',
    'billingPreference', 'billToCompanyID', 'billToCompanyContactID', 'exclusionContractID', 'isDefaultContract',
    'internalCurrencySetupFee', 'internalCurrencyOverageBillingRate', 'organizationalLevelAssociationID',
    'contractExclusionSetID', 'renewedContractID', 'setupFeeBillingCodeID', 'status',
    'timeReportingRequiresStartAndStopTimes',
  ],
  contractService: [
    'contractID', 'serviceID', 'unitPrice', 'unitCost', 'quoteItemID', 'internalCurrencyUnitPrice', 'adjustedPrice',
    'invoiceDescription',
  ],
  serviceCall: ['description', 'status', 'startDateTime', 'endDateTime', 'companyID', 'companyLocationID', 'complete'],
  expenseReport: ['name', 'description', 'submitterId', 'weekEndingDate'],
  expenseItem: [
    'expenseReportId', 'description', 'expenseDate', 'expenseCategory', 'amount', 'companyID', 'haveReceipt',
    'isBillableToCompany', 'isReimbursable', 'paymentType',
  ],
  ticketCharge: [
    'ticketID', 'name', 'description', 'chargeType', 'unitQuantity', 'unitPrice', 'unitCost', 'datePurchased',
    'productID', 'billingCodeID', 'billableToAccount', 'status',
  ],
};

/** The arguments each record create tool's schema requires: [key, label]. Confirm stays disabled while one is missing. */
export const RECORD_REQUIRED: Record<RecordKind, ReadonlyArray<readonly [key: string, label: string]>> = {
  opportunity: [
    ['title', 'A title'], ['companyID', 'A company'], ['ownerResourceId', 'An owner'], ['status', 'A status'],
    ['stage', 'A stage'], ['projectedCloseDate', 'A projected close date'], ['startDate', 'A start date'],
  ],
  quote: [['companyID', 'A company']],
  quoteItem: [['quoteId', 'A quote'], ['quantity', 'A quantity']],
  project: [['companyID', 'A company'], ['projectName', 'A project name'], ['status', 'A status'], ['projectType', 'A project type']],
  phase: [['projectID', 'A project'], ['title', 'A title']],
  task: [['projectID', 'A project'], ['title', 'A title'], ['status', 'A status']],
  contract: [
    ['companyID', 'A company'], ['contractName', 'A contract name'], ['contractType', 'A contract type'],
    ['contractCategory', 'A contract category'], ['startDate', 'A start date'], ['endDate', 'An end date'],
  ],
  contractService: [['contractID', 'A contract'], ['serviceID', 'A service'], ['unitPrice', 'A unit price']],
  serviceCall: [['description', 'A description'], ['startDateTime', 'A start date and time'], ['endDateTime', 'An end date and time']],
  expenseReport: [['name', 'A name'], ['submitterId', 'A submitter'], ['weekEndingDate', 'A week ending date']],
  expenseItem: [
    ['expenseReportId', 'An expense report'], ['description', 'A description'], ['expenseDate', 'An expense date'],
    ['expenseCategory', 'An expense category'], ['amount', 'An amount'],
  ],
  ticketCharge: [['ticketID', 'A ticket'], ['name', 'A name'], ['chargeType', 'A charge type']],
};

/** What each record kind is called in the card heading and success line. */
export const RECORD_NOUNS: Record<RecordKind, string> = {
  opportunity: 'opportunity', quote: 'quote', quoteItem: 'quote item', project: 'project', phase: 'phase',
  task: 'task', contract: 'contract', contractService: 'contract service', serviceCall: 'service call',
  expenseReport: 'expense report', expenseItem: 'expense item', ticketCharge: 'ticket charge',
};

/** The argument that names the record, for the success line. Kinds without one are reported by id. */
export const RECORD_TITLE_KEY: Partial<Record<RecordKind, string>> = {
  opportunity: 'title', quote: 'name', quoteItem: 'name', project: 'projectName', phase: 'title', task: 'title',
  contract: 'contractName', expenseReport: 'name', ticketCharge: 'name', serviceCall: 'description',
};

export const RECORD_KINDS = Object.keys(RECORD_ARG_KEYS) as RecordKind[];

export function isRecordKind(kind: string): kind is RecordKind {
  return Object.prototype.hasOwnProperty.call(RECORD_ARG_KEYS, kind);
}

/** "Opportunity created: Example deal (ID 12)." for a record kind. */
export function describeRecordCreated(kind: RecordKind, id: number, payload: Record<string, unknown>): string {
  const noun = RECORD_NOUNS[kind];
  const key = RECORD_TITLE_KEY[kind];
  const value = key ? payload[key] : undefined;
  const title = typeof value === 'string' && value !== '' ? `: ${value.slice(0, 80)}` : '';
  return `${noun.charAt(0).toUpperCase()}${noun.slice(1)} created${title} (ID ${id}).`;
}

/** Every argument autotask_create_company accepts. Kept in step with its schema by a test. */
export const COMPANY_ARG_KEYS: readonly string[] = [
  'companyName', 'companyType', 'phone', 'address1', 'city', 'state', 'postalCode', 'ownerResourceID', 'isActive',
];

/** Every argument autotask_create_contact accepts. Kept in step with its schema by a test. */
export const CONTACT_ARG_KEYS: readonly string[] = [
  'companyID', 'firstName', 'lastName', 'emailAddress', 'phone', 'title',
];

/** Every argument autotask_create_configuration_item accepts. Kept in step with its schema by a test. */
export const CONFIGURATION_ITEM_ARG_KEYS: readonly string[] = [
  'companyID', 'productID', 'referenceTitle', 'configurationItemType', 'isActive', 'serialNumber', 'referenceNumber',
  'installDate', 'companyLocationID', 'configurationItemCategoryID', 'notes', 'warrantyExpirationDate',
  'allowDuplicateSerial',
];

/** The kinds whose card has no editable inputs: change them in the chat and preview again. */
export const READ_ONLY_KINDS: readonly ConfirmKind[] = [
  'company', 'contact', 'configurationItem',
  'opportunity', 'quote', 'quoteItem', 'project', 'phase', 'task', 'contract', 'contractService', 'serviceCall',
  'expenseReport', 'expenseItem', 'ticketCharge',
];

/** Every argument autotask_create_ticket accepts. Kept in step with its schema by a test. */
export const TICKET_ARG_KEYS: readonly string[] = [
  'companyID',
  'title',
  'description',
  'status',
  'priority',
  'assignedResourceID',
  'assignedResourceRoleID',
  'assignedResourceRoleName',
  'contactID',
  'queueID',
  'dueDateTime',
  'ticketCategory',
  'ticketType',
  'issueType',
  'subIssueType',
  'source',
  'billingCodeID',
  'serviceLevelAgreementID',
  'estimatedHours',
  'projectID',
  'ticketAdditionalContacts',
  'resolution',
  'userDefinedFields',
  'contractID',
  'companyLocationID',
  'configurationItemID',
];

/**
 * The only arguments a time-entry Confirm may send. A subset of
 * autotask_create_time_entry's schema: resourceName is resolved to resourceID
 * by the preview, so the card never needs it.
 */
export const TIME_ENTRY_ARG_KEYS: readonly string[] = [
  'ticketID',
  'taskID',
  'resourceID',
  'roleID',
  'roleName',
  'category',
  'billingCodeID',
  'dateWorked',
  'startDateTime',
  'endDateTime',
  'hoursWorked',
  'summaryNotes',
  'internalNotes',
];

export interface TicketEdits {
  title?: string;
  description?: string;
  priority?: number | null;
  status?: number | null;
  dueDateTime?: string;
}

export interface TimeEntryEdits {
  dateWorked?: string;
  hoursWorked?: number;
  startDateTime?: string;
  endDateTime?: string;
  summaryNotes?: string;
  internalNotes?: string;
  /** Ticket/task entries: a work type id, or null for "Autotask default" (key omitted). */
  billingCodeID?: number | null;
  /** Regular Time entries: the internal billing code name. */
  category?: string;
}

/** Hours between two ISO timestamps, to 2 dp. undefined when unparseable or not forward. */
export function hoursBetween(startIso: string, endIso: string): number | undefined {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (Number.isNaN(start) || Number.isNaN(end) || end <= start) return undefined;
  return Math.round(((end - start) / 3_600_000) * 100) / 100;
}

const FULL_DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

function toUtcIso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Check a date-time argument before it goes to Autotask, which reads a bare
 * "9:30am" as 9:30 UTC today instead of refusing it. A value with an offset is
 * converted to UTC; one with no offset is returned as given.
 */
export function normaliseDateTime(value: string, field: string): string {
  const text = value.trim();
  if (!FULL_DATE_TIME.test(text) || Number.isNaN(Date.parse(text))) {
    throw new Error(
      `${field} must be a full date and time with a UTC offset, e.g. 2026-03-15T09:30:00+13:00 or 2026-03-14T20:30:00Z (got "${value}").`,
    );
  }
  return /[+-]\d{2}:?\d{2}$/.test(text.slice(10)) ? toUtcIso(Date.parse(text)) : text;
}

/** Wall-clock date (YYYY-MM-DD) and time (HH:MM) of an instant in a time zone. */
function wallClock(ms: number, timeZone: string): { date: string; time: string } {
  const parts: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms))) parts[p.type] = p.value;
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** UTC ISO string for a wall-clock date and time in a time zone. undefined when either is blank or invalid. */
export function zonedToUtcIso(date: string, time: string, timeZone: string): string | undefined {
  const wanted = Date.parse(`${date}T${time}:00Z`);
  if (Number.isNaN(wanted)) return undefined;
  // Correct by the zone's offset; the second pass settles times near a daylight-saving change.
  let ms = wanted;
  for (let i = 0; i < 2; i++) {
    const shown = wallClock(ms, timeZone);
    ms += wanted - Date.parse(`${shown.date}T${shown.time}:00Z`);
  }
  return toUtcIso(ms);
}

/** HH:MM to show for a draft date-time. One with no offset is already local time. */
export function localTimeOf(value: unknown, timeZone: string): string {
  if (typeof value !== 'string' || !FULL_DATE_TIME.test(value.trim())) return '';
  const text = value.trim();
  if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(text.slice(10))) return text.slice(11, 16);
  const ms = Date.parse(text);
  return Number.isNaN(ms) ? '' : wallClock(ms, timeZone).time;
}

/**
 * Start and end as sent to Autotask, from what the card shows: both on the
 * date worked, in the user's time zone. An end earlier than the start is on the
 * next day (work past midnight). A blank time gives ''.
 */
export function timeRangeToUtc(
  date: string,
  start: string,
  end: string,
  timeZone: string,
): { startDateTime: string; endDateTime: string } {
  let endDate = date;
  if (start && end && end < start) {
    const next = Date.parse(`${date}T00:00:00Z`) + 86_400_000;
    endDate = Number.isNaN(next) ? date : new Date(next).toISOString().slice(0, 10);
  }
  return {
    startDateTime: zonedToUtcIso(date, start, timeZone) ?? '',
    endDateTime: zonedToUtcIso(endDate, end, timeZone) ?? '',
  };
}

/** The end time (HH:MM) that is `hours` after a start on a date. '' when it cannot be worked out. */
export function endTimeAfter(date: string, start: string, hours: number, timeZone: string): string {
  const from = zonedToUtcIso(date, start, timeZone);
  if (!from || !(hours > 0) || hours >= 24) return '';
  return wallClock(Date.parse(from) + Math.round(hours * 60) * 60_000, timeZone).time;
}

function present(v: unknown): boolean {
  return v !== undefined && v !== null;
}

function pick(source: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (present(source[key])) out[key] = source[key];
  }
  return out;
}

/**
 * The arguments for autotask_create_ticket: the draft's args with the user's
 * edits applied, restricted to the tool's own keys. A null status/priority
 * ("Autotask default") removes the key. An emptied due date removes the key.
 */
export function buildTicketConfirmPayload(
  draftArgs: Record<string, unknown>,
  edits: TicketEdits = {},
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...draftArgs };
  if (edits.title !== undefined) merged.title = edits.title;
  if (edits.description !== undefined) merged.description = edits.description;
  for (const key of ['status', 'priority'] as const) {
    if (edits[key] !== undefined) merged[key] = edits[key];
  }
  if (edits.dueDateTime !== undefined) {
    merged.dueDateTime = edits.dueDateTime.trim() === '' ? undefined : edits.dueDateTime;
  }
  return pick(merged, TICKET_ARG_KEYS);
}

/**
 * The arguments for autotask_create_time_entry. Hours and start/end are one
 * decision, so the last thing the user touched wins: new start/end recompute
 * the hours; new hours drop start/end (they would no longer agree).
 * summaryNotes is always present (the tool requires it), even when empty.
 */
export function buildTimeEntryConfirmPayload(
  draftArgs: Record<string, unknown>,
  edits: TimeEntryEdits = {},
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...draftArgs };
  if (edits.dateWorked !== undefined) merged.dateWorked = edits.dateWorked;
  if (edits.summaryNotes !== undefined) merged.summaryNotes = edits.summaryNotes;
  if (edits.internalNotes !== undefined) {
    merged.internalNotes = edits.internalNotes === '' ? undefined : edits.internalNotes;
  }

  // An empty box and an absent draft value are the same thing.
  const changed = (edit: string | undefined, draft: unknown) =>
    edit !== undefined && (edit || undefined) !== ((draft as string | undefined) || undefined);
  const rangeEdited =
    changed(edits.startDateTime, draftArgs.startDateTime) || changed(edits.endDateTime, draftArgs.endDateTime);
  const hoursEdited = edits.hoursWorked !== undefined && edits.hoursWorked !== draftArgs.hoursWorked;
  if (rangeEdited) {
    if (edits.startDateTime !== undefined) merged.startDateTime = edits.startDateTime || undefined;
    if (edits.endDateTime !== undefined) merged.endDateTime = edits.endDateTime || undefined;
    const computed =
      typeof merged.startDateTime === 'string' && typeof merged.endDateTime === 'string'
        ? hoursBetween(merged.startDateTime, merged.endDateTime)
        : undefined;
    if (computed !== undefined) merged.hoursWorked = computed;
    else if (edits.hoursWorked !== undefined) merged.hoursWorked = edits.hoursWorked;
  } else if (hoursEdited) {
    merged.hoursWorked = edits.hoursWorked;
    merged.startDateTime = undefined;
    merged.endDateTime = undefined;
  }

  const isRegularTime = !present(merged.ticketID) && !present(merged.taskID);
  if (isRegularTime) {
    // Work type on Regular Time is the category name; billingCodeID does not apply.
    merged.billingCodeID = undefined;
    if (edits.category !== undefined) merged.category = edits.category === '' ? undefined : edits.category;
  } else {
    merged.category = undefined;
    // null = "Autotask default": the key is omitted entirely.
    if (edits.billingCodeID !== undefined) merged.billingCodeID = edits.billingCodeID ?? undefined;
  }

  const payload = pick(merged, TIME_ENTRY_ARG_KEYS);
  if (typeof payload.summaryNotes !== 'string') payload.summaryNotes = '';
  return payload;
}

export function buildConfirmPayload(
  kind: ConfirmKind,
  draftArgs: Record<string, unknown>,
  edits: TicketEdits | TimeEntryEdits = {},
): Record<string, unknown> {
  switch (kind) {
    case 'ticket':
      return buildTicketConfirmPayload(draftArgs, edits as TicketEdits);
    case 'timeEntry':
      return buildTimeEntryConfirmPayload(draftArgs, edits as TimeEntryEdits);
    case 'company':
      return pick(draftArgs, COMPANY_ARG_KEYS);
    case 'contact':
      return pick(draftArgs, CONTACT_ARG_KEYS);
    case 'configurationItem':
      return pick(draftArgs, CONFIGURATION_ITEM_ARG_KEYS);
    default:
      return pick(draftArgs, RECORD_ARG_KEYS[kind]);
  }
}

/**
 * What would stop Autotask accepting the record. Used by the server to report
 * problems in the preview, and by the card to keep Confirm disabled until the
 * user has fixed them (for example by entering a due date).
 */
export function blockingProblems(
  kind: ConfirmKind,
  payload: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  const blank = (v: unknown) => typeof v !== 'string' || v.trim() === '';
  if (kind === 'company') {
    if (blank(payload.companyName)) problems.push('A company name is required.');
    if (!present(payload.companyType)) problems.push('A company type is required.');
    return problems;
  }
  if (kind === 'contact') {
    if (!present(payload.companyID)) problems.push('A company is required.');
    if (blank(payload.firstName)) problems.push('A first name is required.');
    if (blank(payload.lastName)) problems.push('A last name is required.');
    return problems;
  }
  if (kind === 'configurationItem') {
    if (!present(payload.companyID)) problems.push('A company is required.');
    if (!present(payload.productID)) {
      problems.push('A product is required. Search products by the model code (manufacturerProductName) to find the productID.');
    }
    if (blank(payload.referenceTitle)) problems.push('A reference title is required.');
    if (!present(payload.configurationItemType)) problems.push('A configuration item type is required.');
    return problems;
  }
  if (isRecordKind(kind)) {
    for (const [key, label] of RECORD_REQUIRED[kind]) {
      const v = payload[key];
      if (!present(v) || (typeof v === 'string' && v.trim() === '')) problems.push(`${label} is required.`);
    }
    return problems;
  }
  if (kind === 'ticket') {
    if (blank(payload.title)) problems.push('A title is required.');
    if (blank(payload.description)) problems.push('A description is required.');
    if (!present(payload.dueDateTime) && !present(payload.ticketCategory)) {
      problems.push(
        'A due date is required: Autotask rejects a new ticket without dueDateTime unless the ticket category supplies a default.',
      );
    } else if (present(payload.dueDateTime) && Number.isNaN(Date.parse(String(payload.dueDateTime)))) {
      problems.push('The due date is not a valid date and time.');
    }
    return problems;
  }
  if (blank(payload.dateWorked)) problems.push('A date worked is required.');
  if (typeof payload.hoursWorked !== 'number' || !(payload.hoursWorked > 0)) {
    problems.push('Hours worked must be greater than zero.');
  }
  if (
    present(payload.startDateTime) && present(payload.endDateTime) &&
    Date.parse(String(payload.endDateTime)) <= Date.parse(String(payload.startDateTime))
  ) {
    problems.push('The end time must be later than the start time.');
  }
  if (!present(payload.resourceID)) problems.push('A resource is required.');
  const isRegularTime = !present(payload.ticketID) && !present(payload.taskID);
  if (isRegularTime && blank(payload.category)) problems.push('Choose a category for this Regular Time entry.');
  if (!isRegularTime && !present(payload.roleID)) problems.push('A role is required for a ticket or task entry.');
  return problems;
}

export interface CreateOutcome {
  ok: boolean;
  /** Error text when !ok. */
  error?: string;
  /** Set when !ok but the reply was not an error either: the record may exist. */
  uncertain?: boolean;
  /** The created record's id when ok and it could be read. */
  id?: number;
}

/** The reply inside the server's untrusted-content boundary (utils/untrusted-content.ts), or the text unchanged. */
function unwrapUntrusted(text: string): string {
  return /^<autotask-data>\n([\s\S]*?)\n<\/autotask-data>/.exec(text)?.[1] ?? text;
}

/**
 * Read the result of a create call as returned through app.callServerTool.
 * The create tools answer { message, data: <new id> } as JSON text inside the
 * untrusted-content boundary, or an { error } envelope with isError set.
 */
export function parseCreateOutcome(result: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
}): CreateOutcome {
  const text = unwrapUntrusted((result.content ?? []).find((c) => c.type === 'text')?.text ?? '');
  if (result.isError) {
    let error = text;
    let uncertain = false;
    try {
      const parsed = JSON.parse(text) as { error?: unknown; uncertain?: unknown };
      if (typeof parsed.error === 'string') error = parsed.error;
      uncertain = parsed.uncertain === true;
    } catch {
      /* plain text error */
    }
    return { ok: false, ...(uncertain && { uncertain }), error: error || 'The create call failed.' };
  }
  let id: number | undefined;
  try {
    const parsed = JSON.parse(text) as { data?: unknown };
    if (typeof parsed.data === 'number') id = parsed.data;
  } catch {
    /* not JSON */
  }
  // No error and no id: never report this as a plain failure, because confirming
  // again could create a duplicate.
  if (id === undefined) {
    return { ok: false, uncertain: true, error: text || 'Autotask did not return a new record id.' };
  }
  return { ok: true, id };
}

/** Payload keys the card shows as editable inputs, per kind. */
export const EDITABLE_KEYS: Record<ConfirmKind, readonly string[]> = {
  ticket: ['title', 'description', 'priority', 'status', 'dueDateTime'],
  timeEntry: [
    'dateWorked', 'hoursWorked', 'startDateTime', 'endDateTime',
    'summaryNotes', 'internalNotes', 'billingCodeID', 'category',
  ],
  // No inputs: these cards show the draft read-only; change it in the chat and preview again.
  company: [],
  contact: [],
  configurationItem: [],
  opportunity: [], quote: [], quoteItem: [], project: [], phase: [], task: [], contract: [], contractService: [],
  serviceCall: [], expenseReport: [], expenseItem: [], ticketCharge: [],
};

export interface OtherFieldRow {
  label: string;
  value: string;
}

function displayValue(v: unknown): string {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

/**
 * The card shows EVERY field Confirm will send. A key is shown if it has an
 * editable input, or a row (rowKeys: the payload keys the server's rows
 * display). Anything else is returned here, to be listed read-only under
 * "Other fields", so a field can never be sent unseen.
 */
export function otherFieldRows(
  kind: ConfirmKind,
  payload: Record<string, unknown>,
  rowKeys: Iterable<string>,
): OtherFieldRow[] {
  const covered = new Set<string>([...EDITABLE_KEYS[kind], ...rowKeys]);
  return Object.keys(payload)
    .filter((k) => !covered.has(k))
    .map((k) => ({ label: k, value: displayValue(payload[k]) }));
}

/**
 * The service call create payload as Autotask names it: the tool's boolean
 * `complete` is Autotask's `isComplete` (a short, 1 or 0). Autotask has no
 * `complete` field.
 */
export function serviceCallCreatePayload(args: Record<string, any>): Record<string, any> {
  const { complete, ...rest } = args;
  return complete === undefined || complete === null ? rest : { ...rest, isComplete: complete === true || complete === 1 ? 1 : 0 };
}

/**
 * The ticket charge create payload as Autotask names it: the tool's
 * `billableToAccount` is Autotask's `isBillableToCompany`. Neither
 * `billableToAccount` nor `isBillableToAccount` exists on TicketCharges.
 */
export function ticketChargeCreatePayload(args: Record<string, any>): Record<string, any> {
  const { billableToAccount, ...rest } = args;
  return billableToAccount === undefined || billableToAccount === null ? rest : { ...rest, isBillableToCompany: billableToAccount };
}
