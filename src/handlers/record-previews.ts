// Draft builder for the record previews: opportunity, quote, quote item,
// project, phase, task, contract, contract service, service call, expense
// report, expense item and ticket charge.
//
// Each preview takes the same arguments as its create tool (none mandatory),
// asks Autotask what it requires (the shared required-fields check), resolves
// ids to names, and shows EVERY supplied argument on a read-only card. It
// writes nothing: every service call here is a read.
//
// A spec per kind says how the create tool's arguments become the payload
// Autotask sees (field renames and the defaults the create handler applies), so
// the required-fields check judges what would really be sent, and how each
// argument is shown. An argument a spec forgets is still shown, as a plain row.

import type { AutotaskService } from '../services/autotask.service.js';
import {
  RECORD_ARG_KEYS,
  RECORD_NOUNS,
  blockingProblems,
  EDITABLE_KEYS,
  type RecordKind,
} from './confirm-payload.js';
import {
  applyFieldCheck,
  finishReadOnlyDraft,
  personName,
  pickKeys,
  pickLabel,
  safely,
  type ConfirmDraft,
  type ConfirmRow,
  type DraftDeps,
} from './confirm.builder.js';
import { humaniseFieldName } from '../utils/required-fields.js';

type RefType =
  | 'company' | 'contact' | 'resource' | 'project' | 'contract' | 'quote' | 'opportunity' | 'ticket'
  | 'expenseReport' | 'service' | 'product' | 'serviceBundle' | 'location';

const REFS: Record<RefType, { noun: string; get: (s: AutotaskService, id: number) => Promise<any>; name: (r: any) => string | undefined }> = {
  company: { noun: 'Company', get: (s, id) => s.getCompany(id), name: (r) => r?.companyName },
  contact: { noun: 'Contact', get: (s, id) => s.getContact(id), name: (r) => personName(r) },
  resource: { noun: 'Resource', get: (s, id) => s.getResource(id), name: (r) => personName(r) },
  project: { noun: 'Project', get: (s, id) => s.getProject(id), name: (r) => r?.projectName },
  contract: { noun: 'Contract', get: (s, id) => s.getContract(id), name: (r) => r?.contractName },
  quote: { noun: 'Quote', get: (s, id) => s.getQuote(id), name: (r) => r?.name ?? r?.title },
  opportunity: { noun: 'Opportunity', get: (s, id) => s.getOpportunity(id), name: (r) => r?.title },
  ticket: {
    noun: 'Ticket',
    get: (s, id) => s.getTicket(id),
    name: (r) => [r?.ticketNumber, r?.title].filter(Boolean).join(' - ') || undefined,
  },
  expenseReport: { noun: 'Expense report', get: (s, id) => s.getExpenseReport(id), name: (r) => r?.name },
  service: { noun: 'Service', get: (s, id) => s.getService(id), name: (r) => r?.name },
  product: { noun: 'Product', get: (s, id) => s.getProduct(id), name: (r) => r?.name },
  serviceBundle: { noun: 'Service bundle', get: (s, id) => s.getServiceBundle(id), name: (r) => r?.name },
  location: { noun: 'Location', get: (s, id) => s.getCompanyLocation(id), name: (r) => r?.name },
};

type Show = 'text' | 'bool' | { ref: RefType } | { pick: readonly [entity: string, field: string] };

interface FieldSpec {
  key: string;
  label: string;
  show?: Show;
}

interface RecordSpec {
  /** The Autotask entity whose field information the required-fields check reads. */
  entity: string;
  fields: FieldSpec[];
  /** Create-tool argument -> Autotask field, where the two differ. */
  apiNames?: Record<string, string>;
  /** Values the create handler fills in when the argument is absent, by Autotask field. */
  defaults?: Record<string, unknown>;
  /** Final adjustments the create handler makes to the payload (renames, derived fields). */
  toApi?: (api: Record<string, unknown>) => void;
  /** Autotask fields set by `toApi` that are not create arguments. */
  extraApiKeys?: readonly string[];
  /** Required fields Autotask fills in itself for these args, so they are not reported missing. */
  skipMissing?: (args: Record<string, unknown>) => readonly string[];
  /** Problems and oddities in the arguments themselves. */
  review?: (args: Record<string, any>) => { errors?: string[]; warnings?: string[] };
}

const isSet = (v: unknown): boolean => v !== undefined && v !== null && v !== '';

function endBeforeStart(start: unknown, end: unknown): boolean {
  if (typeof start !== 'string' || typeof end !== 'string') return false;
  const a = Date.parse(start);
  const b = Date.parse(end);
  return !Number.isNaN(a) && !Number.isNaN(b) && b < a;
}

const CONTRACT_PICKS: Array<[string, string]> = [
  ['contractType', 'Contract type'], ['contractCategory', 'Contract category'],
  ['contractPeriodType', 'Period type'], ['billingPreference', 'Billing preference'],
];

export const RECORD_SPECS: Record<RecordKind, RecordSpec> = {
  opportunity: {
    entity: 'Opportunities',
    apiNames: { ownerResourceId: 'ownerResourceID', contactId: 'contactID' },
    defaults: { probability: 50, amount: 0, cost: 0, useQuoteTotals: true },
    fields: [
      { key: 'title', label: 'Title' },
      { key: 'companyID', label: 'Company', show: { ref: 'company' } },
      { key: 'contactId', label: 'Contact', show: { ref: 'contact' } },
      { key: 'ownerResourceId', label: 'Owner', show: { ref: 'resource' } },
      { key: 'status', label: 'Status', show: { pick: ['Opportunities', 'status'] } },
      { key: 'stage', label: 'Stage', show: { pick: ['Opportunities', 'stage'] } },
      { key: 'opportunityCategoryID', label: 'Category', show: { pick: ['Opportunities', 'opportunityCategoryID'] } },
      { key: 'startDate', label: 'Start date' },
      { key: 'projectedCloseDate', label: 'Projected close' },
      { key: 'probability', label: 'Probability (%)' },
      { key: 'amount', label: 'Revenue' },
      { key: 'cost', label: 'Cost' },
      { key: 'useQuoteTotals', label: 'Use quote totals', show: 'bool' },
      { key: 'totalAmountMonths', label: 'Total amount months' },
      { key: 'description', label: 'Description' },
    ],
    review: (a) => ({
      errors: endBeforeStart(a.startDate, a.projectedCloseDate) ? ['The projected close date is before the start date.'] : [],
    }),
  },

  quote: {
    entity: 'Quotes',
    apiNames: { contactId: 'contactID', opportunityId: 'opportunityID' },
    fields: [
      { key: 'name', label: 'Name' },
      { key: 'companyID', label: 'Company', show: { ref: 'company' } },
      { key: 'contactId', label: 'Contact', show: { ref: 'contact' } },
      { key: 'opportunityId', label: 'Opportunity', show: { ref: 'opportunity' } },
      { key: 'effectiveDate', label: 'Effective date' },
      { key: 'expirationDate', label: 'Expiration date' },
      { key: 'description', label: 'Description' },
    ],
    // The bill-to, ship-to and sold-to locations are not arguments: the create
    // call fills them from the company's first location, so they are never
    // reported missing (they are not in the settable set).
    review: (a) => ({
      errors: endBeforeStart(a.effectiveDate, a.expirationDate) ? ['The expiration date is before the effective date.'] : [],
    }),
  },

  quoteItem: {
    entity: 'QuoteItems',
    apiNames: { quoteId: 'quoteID' },
    defaults: { unitDiscount: 0, lineDiscount: 0, percentageDiscount: 0, isOptional: false },
    // The create call works the item type out from the reference and, for a
    // product, takes the billing period from the product (else One-Time).
    toApi: (api) => {
      if (!isSet(api.quoteItemType)) {
        api.quoteItemType = isSet(api.serviceID) ? 11 : isSet(api.serviceBundleID) ? 12 : isSet(api.productID) ? 1 : 2;
      }
      if (!isSet(api.periodType) && api.quoteItemType === 1) api.periodType = 1;
    },
    // Autotask names a service, product or bundle line itself.
    skipMissing: (a) => (isSet(a.serviceID) || isSet(a.productID) || isSet(a.serviceBundleID) ? ['name'] : []),
    fields: [
      { key: 'quoteId', label: 'Quote', show: { ref: 'quote' } },
      { key: 'name', label: 'Name' },
      { key: 'description', label: 'Description' },
      { key: 'serviceID', label: 'Service', show: { ref: 'service' } },
      { key: 'productID', label: 'Product', show: { ref: 'product' } },
      { key: 'serviceBundleID', label: 'Service bundle', show: { ref: 'serviceBundle' } },
      { key: 'quoteItemType', label: 'Item type', show: { pick: ['QuoteItems', 'quoteItemType'] } },
      { key: 'quantity', label: 'Quantity' },
      { key: 'unitPrice', label: 'Unit price' },
      { key: 'unitCost', label: 'Unit cost' },
      { key: 'unitDiscount', label: 'Unit discount' },
      { key: 'lineDiscount', label: 'Line discount' },
      { key: 'percentageDiscount', label: 'Percentage discount' },
      { key: 'periodType', label: 'Billing period', show: { pick: ['QuoteItems', 'periodType'] } },
      { key: 'isOptional', label: 'Optional', show: 'bool' },
      { key: 'sortOrderID', label: 'Sort order' },
    ],
    review: (a) => {
      const refs = ['serviceID', 'productID', 'serviceBundleID'].filter((k) => isSet(a[k]));
      const warnings: string[] = [];
      if (refs.length > 1) warnings.push(`Set exactly one of serviceID, productID and serviceBundleID (got ${refs.join(', ')}).`);
      if (refs.length === 0 && !isSet(a.quoteItemType)) {
        warnings.push('No service, product or service bundle is set, so the line is created as a cost-type item.');
      }
      return { warnings };
    },
  },

  project: {
    entity: 'Projects',
    // The create call turns the YYYY-MM-DD dates into startDateTime/endDateTime.
    toApi: (api) => {
      if (isSet(api.startDate) && !isSet(api.startDateTime)) { api.startDateTime = `${api.startDate}T00:00:00Z`; delete api.startDate; }
      if (isSet(api.endDate) && !isSet(api.endDateTime)) { api.endDateTime = `${api.endDate}T00:00:00Z`; delete api.endDate; }
    },
    extraApiKeys: ['startDateTime', 'endDateTime'],
    fields: [
      { key: 'projectName', label: 'Name' },
      { key: 'companyID', label: 'Company', show: { ref: 'company' } },
      { key: 'projectType', label: 'Type', show: { pick: ['Projects', 'projectType'] } },
      { key: 'status', label: 'Status', show: { pick: ['Projects', 'status'] } },
      { key: 'projectLeadResourceID', label: 'Project lead', show: { ref: 'resource' } },
      { key: 'startDate', label: 'Start date' },
      { key: 'endDate', label: 'End date' },
      { key: 'estimatedHours', label: 'Estimated hours' },
      { key: 'description', label: 'Description' },
    ],
    review: (a) => ({
      errors: endBeforeStart(a.startDate, a.endDate) ? ['The end date is before the start date.'] : [],
    }),
  },

  phase: {
    entity: 'Phases',
    fields: [
      { key: 'projectID', label: 'Project', show: { ref: 'project' } },
      { key: 'title', label: 'Title' },
      { key: 'startDate', label: 'Start date' },
      { key: 'dueDate', label: 'Due date' },
      { key: 'estimatedHours', label: 'Estimated hours' },
      { key: 'description', label: 'Description' },
    ],
    review: (a) => ({
      errors: endBeforeStart(a.startDate, a.dueDate) ? ['The due date is before the start date.'] : [],
    }),
  },

  task: {
    entity: 'Tasks',
    defaults: { taskType: 1 },
    fields: [
      { key: 'projectID', label: 'Project', show: { ref: 'project' } },
      { key: 'title', label: 'Title' },
      { key: 'status', label: 'Status', show: { pick: ['Tasks', 'status'] } },
      { key: 'taskType', label: 'Task type', show: { pick: ['Tasks', 'taskType'] } },
      { key: 'assignedResourceID', label: 'Assigned to', show: { ref: 'resource' } },
      { key: 'assignedResourceRoleID', label: 'Role ID' },
      { key: 'departmentID', label: 'Department ID' },
      { key: 'billingCodeID', label: 'Work type ID' },
      { key: 'phaseID', label: 'Phase ID' },
      { key: 'isTaskBillable', label: 'Billable', show: 'bool' },
      { key: 'startDateTime', label: 'Start' },
      { key: 'endDateTime', label: 'End' },
      { key: 'estimatedHours', label: 'Estimated hours' },
      { key: 'description', label: 'Description' },
    ],
    review: (a) => ({
      errors: endBeforeStart(a.startDateTime, a.endDateTime) ? ['The end is before the start.'] : [],
    }),
  },

  contract: {
    entity: 'Contracts',
    fields: [
      { key: 'contractName', label: 'Name' },
      { key: 'companyID', label: 'Company', show: { ref: 'company' } },
      { key: 'contactID', label: 'Contact', show: { ref: 'contact' } },
      ...CONTRACT_PICKS.map(([key, label]): FieldSpec => ({ key, label, show: { pick: ['Contracts', key] } })),
      { key: 'status', label: 'Status', show: { pick: ['Contracts', 'status'] } },
      { key: 'startDate', label: 'Start date' },
      { key: 'endDate', label: 'End date' },
      { key: 'contractNumber', label: 'Contract number' },
      { key: 'purchaseOrderNumber', label: 'Purchase order number' },
      { key: 'opportunityID', label: 'Opportunity', show: { ref: 'opportunity' } },
      { key: 'renewedContractID', label: 'Renews contract', show: { ref: 'contract' } },
      { key: 'exclusionContractID', label: 'Exclusion contract', show: { ref: 'contract' } },
      { key: 'billToCompanyID', label: 'Bill-to company', show: { ref: 'company' } },
      { key: 'billToCompanyContactID', label: 'Bill-to contact', show: { ref: 'contact' } },
      { key: 'isDefaultContract', label: 'Default contract', show: 'bool' },
      { key: 'estimatedCost', label: 'Estimated cost' },
      { key: 'estimatedHours', label: 'Estimated hours' },
      { key: 'estimatedRevenue', label: 'Estimated revenue' },
      { key: 'setupFee', label: 'Setup fee' },
      { key: 'setupFeeBillingCodeID', label: 'Setup fee billing code ID' },
      { key: 'overageBillingRate', label: 'Overage billing rate' },
      { key: 'internalCurrencySetupFee', label: 'Setup fee (internal currency)' },
      { key: 'internalCurrencyOverageBillingRate', label: 'Overage rate (internal currency)' },
      { key: 'serviceLevelAgreementID', label: 'SLA ID' },
      { key: 'organizationalLevelAssociationID', label: 'Organizational level association ID' },
      { key: 'contractExclusionSetID', label: 'Contract exclusion set ID' },
      { key: 'timeReportingRequiresStartAndStopTimes', label: 'Time reporting needs start and stop times' },
      { key: 'description', label: 'Description' },
    ],
    review: (a) => ({
      errors: endBeforeStart(a.startDate, a.endDate) ? ['The end date is before the start date.'] : [],
    }),
  },

  contractService: {
    entity: 'ContractServices',
    fields: [
      { key: 'contractID', label: 'Contract', show: { ref: 'contract' } },
      { key: 'serviceID', label: 'Service', show: { ref: 'service' } },
      { key: 'unitPrice', label: 'Unit price' },
      { key: 'unitCost', label: 'Unit cost' },
      { key: 'adjustedPrice', label: 'Adjusted price' },
      { key: 'internalCurrencyUnitPrice', label: 'Unit price (internal currency)' },
      { key: 'quoteItemID', label: 'Quote item ID' },
      { key: 'invoiceDescription', label: 'Invoice description' },
    ],
  },

  serviceCall: {
    entity: 'ServiceCalls',
    // Autotask's field is isComplete (1 or 0); the tool argument stays `complete`.
    apiNames: { complete: 'isComplete' },
    toApi: (api) => { if (typeof api.isComplete === 'boolean') api.isComplete = api.isComplete ? 1 : 0; },
    fields: [
      { key: 'description', label: 'Description' },
      { key: 'companyID', label: 'Company', show: { ref: 'company' } },
      { key: 'companyLocationID', label: 'Location', show: { ref: 'location' } },
      { key: 'status', label: 'Status', show: { pick: ['ServiceCalls', 'status'] } },
      { key: 'startDateTime', label: 'Start' },
      { key: 'endDateTime', label: 'End' },
      { key: 'complete', label: 'Complete', show: 'bool' },
    ],
    review: (a) => ({
      errors: endBeforeStart(a.startDateTime, a.endDateTime) ? ['The end is before the start.'] : [],
    }),
  },

  expenseReport: {
    entity: 'ExpenseReports',
    // Autotask's field is weekEnding; the tool argument stays weekEndingDate.
    apiNames: { submitterId: 'submitterID', weekEndingDate: 'weekEnding' },
    fields: [
      { key: 'name', label: 'Name' },
      { key: 'submitterId', label: 'Submitter', show: { ref: 'resource' } },
      { key: 'weekEndingDate', label: 'Week ending' },
      { key: 'description', label: 'Description' },
    ],
  },

  expenseItem: {
    entity: 'ExpenseItems',
    apiNames: { expenseReportId: 'expenseReportID', amount: 'expenseCurrencyExpenseAmount' },
    // What the create handler fills in when the argument is absent.
    defaults: { companyID: 0, haveReceipt: false, isBillableToCompany: false, isReimbursable: true, paymentType: 10 },
    fields: [
      { key: 'expenseReportId', label: 'Expense report', show: { ref: 'expenseReport' } },
      { key: 'description', label: 'Description' },
      { key: 'expenseDate', label: 'Expense date' },
      { key: 'expenseCategory', label: 'Category', show: { pick: ['ExpenseItems', 'expenseCategory'] } },
      { key: 'amount', label: 'Amount' },
      { key: 'companyID', label: 'Company', show: { ref: 'company' } },
      { key: 'paymentType', label: 'Payment type', show: { pick: ['ExpenseItems', 'paymentType'] } },
      { key: 'haveReceipt', label: 'Receipt attached', show: 'bool' },
      { key: 'isBillableToCompany', label: 'Billable to company', show: 'bool' },
      { key: 'isReimbursable', label: 'Reimbursable', show: 'bool' },
    ],
    review: (a) => ({
      warnings: isSet(a.companyID)
        ? []
        : ['No company is set, so the expense is recorded as internal (company 0).'],
    }),
  },

  ticketCharge: {
    entity: 'TicketCharges',
    // Autotask's field is isBillableToCompany; the tool argument stays billableToAccount.
    apiNames: { billableToAccount: 'isBillableToCompany' },
    fields: [
      { key: 'ticketID', label: 'Ticket', show: { ref: 'ticket' } },
      { key: 'name', label: 'Name' },
      { key: 'chargeType', label: 'Charge type', show: { pick: ['TicketCharges', 'chargeType'] } },
      { key: 'status', label: 'Status', show: { pick: ['TicketCharges', 'status'] } },
      { key: 'productID', label: 'Product', show: { ref: 'product' } },
      { key: 'unitQuantity', label: 'Quantity' },
      { key: 'unitPrice', label: 'Unit price' },
      { key: 'unitCost', label: 'Unit cost' },
      { key: 'datePurchased', label: 'Date incurred' },
      { key: 'billingCodeID', label: 'Billing code ID' },
      { key: 'billableToAccount', label: 'Billable to client', show: 'bool' },
      { key: 'description', label: 'Description' },
    ],
  },
};

/** The payload Autotask would receive for these arguments: renames and the create handler's defaults applied. */
function toApiPayload(spec: RecordSpec, args: Record<string, unknown>): Record<string, unknown> {
  const api: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) api[spec.apiNames?.[key] ?? key] = value;
  for (const [key, value] of Object.entries(spec.defaults ?? {})) if (!isSet(api[key])) api[key] = value;
  spec.toApi?.(api);
  return api;
}

/** Every Autotask field the create tool can set, for filtering the required-fields check. */
function settableApiKeys(kind: RecordKind, spec: RecordSpec): string[] {
  const names = RECORD_ARG_KEYS[kind].map((k) => spec.apiNames?.[k] ?? k);
  const probe = toApiPayload(spec, Object.fromEntries(RECORD_ARG_KEYS[kind].map((k) => [k, 1])));
  return [...new Set([...names, ...Object.keys(spec.defaults ?? {}), ...(spec.extraApiKeys ?? []), ...Object.keys(probe)])];
}

const display = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v));

/** Draft a record create. Reads only. */
export async function buildRecordDraft(kind: RecordKind, input: Record<string, any>, deps: DraftDeps): Promise<ConfirmDraft> {
  const { service, logger } = deps;
  const spec = RECORD_SPECS[kind];
  const args = pickKeys(input, RECORD_ARG_KEYS[kind]);
  const warnings: string[] = [];
  const errors = blockingProblems(kind, args);

  const review = spec.review?.(args);
  for (const e of review?.errors ?? []) errors.push(e);
  for (const w of review?.warnings ?? []) warnings.push(w);

  const apiPayload = toApiPayload(spec, args);
  const settable = settableApiKeys(kind, spec);
  const fields = await applyFieldCheck(spec.entity, apiPayload, deps, {
    onlyKeys: settable,
    skipMissing: spec.skipMissing?.(args) ?? [],
    editable: EDITABLE_KEYS[kind],
  }, warnings, errors);

  const shown = new Set(spec.fields.map((f) => f.key));
  const all: FieldSpec[] = [
    ...spec.fields,
    // An argument the spec has no row for is still shown, plainly.
    ...Object.keys(args).filter((k) => !shown.has(k)).map((key): FieldSpec => ({ key, label: humaniseFieldName(key) })),
  ];

  const rows = (await Promise.all(all.map(async (f): Promise<ConfirmRow | null> => {
    const v = args[f.key];
    if (v === undefined) return null;
    const show = f.show ?? 'text';
    if (show === 'bool') return { label: f.label, value: v ? 'Yes' : 'No', keys: [f.key] };
    if (show === 'text') return { label: f.label, value: display(v), keys: [f.key] };
    if ('pick' in show) {
      const label = await pickLabel(deps, show.pick[0], show.pick[1], v);
      return { label: f.label, value: label ? `${label} (${display(v)})` : `#${display(v)}`, keys: [f.key] };
    }
    const ref = REFS[show.ref];
    const found = await safely(() => ref.get(service, v as number), logger, f.label);
    if (found === null) {
      errors.push(`${ref.noun} ${display(v)} was not found.`);
      return { label: f.label, value: `ID ${display(v)} (not found)`, keys: [f.key] };
    }
    const name = ref.name(found);
    return { label: f.label, value: name ? name : `ID ${display(v)}`, keys: [f.key] };
  }))).filter((r): r is ConfirmRow => r !== null);

  return finishReadOnlyDraft(kind, `Create ${RECORD_NOUNS[kind]}`, args, rows, warnings, errors, fields);
}
