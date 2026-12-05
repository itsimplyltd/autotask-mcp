// Pure helpers shared by the server (preview tools) and the confirm card
// (ui/confirm-card.ts). No imports and no DOM access: the card bundles this
// file, and the tests exercise it directly.
//
// THE RULE THIS FILE EXISTS FOR: Confirm sends only the create tool's own
// arguments. Anything display-only (names, option lists, warnings) stays on
// the card. A gateway's shape check refuses unknown keys, so a stray key would
// make Confirm fail, and a missing key would silently write the wrong record.

export type ConfirmKind = 'ticket' | 'timeEntry';

export const CREATE_TOOL_FOR_KIND: Record<ConfirmKind, string> = {
  ticket: 'autotask_create_ticket',
  timeEntry: 'autotask_create_time_entry',
};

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
  return kind === 'ticket'
    ? buildTicketConfirmPayload(draftArgs, edits as TicketEdits)
    : buildTimeEntryConfirmPayload(draftArgs, edits as TimeEntryEdits);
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
  /** The created record's id when ok and it could be read. */
  id?: number;
}

/**
 * Read the result of a create call as returned through app.callServerTool.
 * The create tools answer { message, data: <new id> } as JSON text, or an
 * { error } envelope with isError set.
 */
export function parseCreateOutcome(result: {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}): CreateOutcome {
  const text = (result.content ?? []).find((c) => c.type === 'text')?.text ?? '';
  if (result.isError) {
    let error = text;
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === 'string') error = parsed.error;
    } catch {
      /* plain text error */
    }
    return { ok: false, error: error || 'The create call failed.' };
  }
  let id: number | undefined;
  try {
    const parsed = JSON.parse(text) as { data?: unknown };
    if (typeof parsed.data === 'number') id = parsed.data;
  } catch {
    /* not JSON */
  }
  if (id === undefined) {
    const sc = result.structuredContent as { data?: unknown } | undefined;
    if (typeof sc?.data === 'number') id = sc.data;
  }
  // Some create paths answer with a "please specify" message and no id; that
  // is not a success.
  if (id === undefined) {
    return { ok: false, error: text || 'Autotask did not return a new record id.' };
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
