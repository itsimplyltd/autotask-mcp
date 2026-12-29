// Previews for opportunity, quote, quote item, project, phase, task, contract,
// contract service, service call, expense report, expense item and ticket
// charge. Fictional ids and names only.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')),
  },
}));

import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { formatPreviewText } from '../src/handlers/confirm.builder';
import { buildRecordDraft } from '../src/handlers/record-previews';
import {
  CREATE_TOOL_FOR_KIND,
  PREVIEW_TOOL_FOR_KIND,
  RECORD_ARG_KEYS,
  RECORD_KINDS,
  RECORD_REQUIRED,
  blockingProblems,
  buildConfirmPayload,
  describeRecordCreated,
  serviceCallCreatePayload,
  ticketChargeCreatePayload,
  type RecordKind,
} from '../src/handlers/confirm-payload';
import { RequiredFieldsChecker } from '../src/utils/required-fields';
import type { FieldInfo } from '../src/services/picklist.cache';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');
const config: McpServerConfig = {
  name: 'test-server',
  version: '0.0.0',
  autotask: {
    username: 'user@example.com',
    secret: 'secret',
    integrationCode: 'integration-code',
    apiUrl: 'https://webservices2.autotask.net/ATServicesRest/',
  },
};

const f = (name: string, over: Partial<FieldInfo> = {}): FieldInfo => ({
  name, dataType: 'string', isRequired: false, isReadOnly: false, isQueryable: true, isReference: false, isPickList: false, ...over,
});
const req = (name: string, over: Partial<FieldInfo> = {}) => f(name, { isRequired: true, ...over });
const pick = (name: string, values: Array<[string, string, boolean?]>, over: Partial<FieldInfo> = {}) =>
  f(name, { isPickList: true, picklistValues: values.map(([value, label, isActive]) => ({ value, label, isActive: isActive ?? true })), ...over });

// What Autotask's field information says about each entity (a fictional but
// plausible shape: required fields and picklists).
const META: Record<string, FieldInfo[]> = {
  Opportunities: [
    req('title'), req('companyID'), req('ownerResourceID', { label: 'Owner' }),
    req('status', { isPickList: true, picklistValues: [{ value: '1', label: 'Active', isActive: true }, { value: '2', label: 'Lost', isActive: true }] }),
    req('stage', { isPickList: true, picklistValues: [{ value: '5', label: 'Qualified', isActive: true }, { value: '6', label: 'Retired stage', isActive: false }] }),
    req('projectedCloseDate'), req('startDate'), req('probability'), req('amount'), req('cost'),
    f('useQuoteTotals'), f('totalAmountMonths'), f('contactID'), f('description'),
    pick('opportunityCategoryID', [['3', 'Renewal']]),
  ],
  Quotes: [
    req('companyID'), f('name'), f('description'), f('contactID'), f('opportunityID'), f('effectiveDate'), f('expirationDate'),
    req('billToLocationID'), req('shipToLocationID'), req('soldToLocationID'),
  ],
  QuoteItems: [
    req('quoteID'), req('quantity'), req('name'), req('quoteItemType', { isPickList: true, picklistValues: [{ value: '1', label: 'Product', isActive: true }, { value: '11', label: 'Service', isActive: true }] }),
    req('periodType', { isPickList: true, picklistValues: [{ value: '1', label: 'One-Time', isActive: true }, { value: '2', label: 'Monthly', isActive: true }] }),
    f('description'), f('unitPrice'), f('unitCost'), f('unitDiscount'), f('lineDiscount'), f('percentageDiscount'),
    f('isOptional'), f('serviceID'), f('productID'), f('serviceBundleID'), f('sortOrderID'),
  ],
  Projects: [
    req('companyID'), req('projectName'), req('status', { isPickList: true, picklistValues: [{ value: '1', label: 'New', isActive: true }] }),
    req('projectType', { isPickList: true, picklistValues: [{ value: '5', label: 'Client', isActive: true }] }),
    req('startDateTime'), req('endDateTime'), f('description'), f('projectLeadResourceID'), f('estimatedHours'),
  ],
  Phases: [req('projectID'), req('title'), f('description'), f('startDate'), f('dueDate'), f('estimatedHours')],
  Tasks: [
    req('projectID'), req('title'), req('status', { isPickList: true, picklistValues: [{ value: '1', label: 'New', isActive: true }] }),
    req('taskType', { isPickList: true, picklistValues: [{ value: '1', label: 'Fixed Work', isActive: true }, { value: '2', label: 'Fixed Duration', isActive: true }] }),
    f('description'), f('assignedResourceID'), f('estimatedHours'), f('startDateTime'), f('endDateTime'),
    f('assignedResourceRoleID'), f('billingCodeID'), f('departmentID'), f('isTaskBillable'), f('phaseID'),
  ],
  Contracts: [
    req('companyID'), req('contractName'), req('contractType', { isPickList: true, picklistValues: [{ value: '7', label: 'Recurring Service', isActive: true }] }),
    req('contractCategory', { isPickList: true, picklistValues: [{ value: '9', label: 'Managed', isActive: true }] }),
    req('startDate'), req('endDate'),
    ...['contactID', 'contractNumber', 'contractPeriodType', 'description', 'estimatedCost', 'estimatedHours', 'estimatedRevenue',
      'setupFee', 'overageBillingRate', 'serviceLevelAgreementID', 'purchaseOrderNumber', 'opportunityID', 'billingPreference',
      'billToCompanyID', 'billToCompanyContactID', 'exclusionContractID', 'isDefaultContract', 'internalCurrencySetupFee',
      'internalCurrencyOverageBillingRate', 'organizationalLevelAssociationID', 'contractExclusionSetID', 'renewedContractID',
      'setupFeeBillingCodeID', 'status', 'timeReportingRequiresStartAndStopTimes'].map((n) => f(n)),
  ],
  ContractServices: [
    req('contractID'), req('serviceID'), req('unitPrice'), f('unitCost'), f('quoteItemID'), f('internalCurrencyUnitPrice'),
    f('adjustedPrice'), f('invoiceDescription'),
  ],
  ServiceCalls: [
    req('description'), req('startDateTime'), req('endDateTime'), f('companyID'), f('companyLocationID'), f('isComplete'),
    pick('status', [['1', 'Scheduled'], ['2', 'Done']]),
  ],
  ExpenseReports: [req('name'), req('submitterID'), req('weekEnding'), f('description')],
  ExpenseItems: [
    req('expenseReportID'), req('description'), req('expenseDate'), req('expenseCurrencyExpenseAmount'),
    req('expenseCategory', { isPickList: true, picklistValues: [{ value: '3', label: 'Travel', isActive: true }, { value: '4', label: 'Old category', isActive: false }] }),
    req('companyID'), req('haveReceipt'), req('isBillableToCompany'), req('isReimbursable'),
    req('paymentType', { isPickList: true, picklistValues: [{ value: '10', label: 'Cash', isActive: true }] }),
  ],
  TicketCharges: [
    req('ticketID'), req('name'),
    req('chargeType', { isPickList: true, picklistValues: [{ value: '4', label: 'Operational', isActive: true }, { value: '5', label: 'Old type', isActive: false }] }),
    f('description'), f('unitQuantity'), f('unitPrice'), f('unitCost'), f('datePurchased'), f('productID'), f('billingCodeID'),
    f('isBillableToCompany'), pick('status', [['1', 'New']]),
  ],
};

const picklists = {
  getPicklistValues: jest.fn(async (entity: string, field: string) =>
    (META[entity]?.find((x) => x.name === field)?.picklistValues ?? []).map((x) => ({ ...x }))),
  getFields: jest.fn(async (entity: string) => META[entity] ?? []),
  getUdfDefinitions: jest.fn(async () => []),
};

/** A service whose reads succeed and whose writes fail the test. */
function fakeService(overrides: Record<string, any> = {}) {
  const writes: string[] = [];
  const reads: Record<string, any> = {
    getCompany: jest.fn(async () => ({ companyName: 'Acme Test Co' })),
    getContact: jest.fn(async () => ({ firstName: 'Sam', lastName: 'Sample' })),
    getResource: jest.fn(async () => ({ firstName: 'Alex', lastName: 'Example' })),
    getProject: jest.fn(async () => ({ projectName: 'Example Rollout' })),
    getContract: jest.fn(async () => ({ contractName: 'Example Managed Contract' })),
    getQuote: jest.fn(async () => ({ name: 'Example Quote' })),
    getOpportunity: jest.fn(async () => ({ title: 'Example Deal' })),
    getTicket: jest.fn(async () => ({ ticketNumber: 'T20260101.0001', title: 'Example ticket' })),
    getExpenseReport: jest.fn(async () => ({ name: 'Example Expenses' })),
    getService: jest.fn(async () => ({ name: 'Example Service' })),
    getProduct: jest.fn(async () => ({ name: 'Example Product' })),
    getServiceBundle: jest.fn(async () => ({ name: 'Example Bundle' })),
    getCompanyLocation: jest.fn(async () => ({ name: 'Head Office' })),
    ...overrides,
  };
  const service = new Proxy(reads, {
    get(target, prop: string) {
      if (/^(create|update|delete|raw)/.test(prop)) return () => { writes.push(prop); throw new Error(`preview must not call ${prop}`); };
      return target[prop];
    },
  }) as unknown as AutotaskService;
  return { service, reads, writes };
}

const checker = () => new RequiredFieldsChecker(async (e) => META[e] ?? [], logger);
const deps = (service: AutotaskService, withChecker = true) => ({
  service, picklists: picklists as any, logger, ...(withChecker && { requiredFields: checker() }),
});

// Every argument each create tool accepts, with plausible values.
const FULL: Record<RecordKind, Record<string, unknown>> = {
  opportunity: {
    title: 'Example Deal', companyID: 900, ownerResourceId: 12, status: 1, stage: 5, projectedCloseDate: '2027-03-31',
    startDate: '2027-01-04', probability: 60, amount: 5000, cost: 3000, useQuoteTotals: false, totalAmountMonths: 12,
    contactId: 77, description: 'Renewal', opportunityCategoryID: 3,
  },
  quote: {
    name: 'Example Quote', description: 'Quote notes', companyID: 900, contactId: 77, opportunityId: 31,
    effectiveDate: '2027-01-04', expirationDate: '2027-02-04',
  },
  quoteItem: {
    quoteId: 55, name: 'Line one', description: 'A line', quantity: 2, unitPrice: 100, unitCost: 60, unitDiscount: 5,
    lineDiscount: 10, percentageDiscount: 2, isOptional: true, serviceID: 8, productID: 4400, serviceBundleID: 9,
    sortOrderID: 1, quoteItemType: 11, periodType: 2,
  },
  project: {
    companyID: 900, projectName: 'Example Rollout', description: 'Roll it out', status: 1, startDate: '2027-01-04',
    endDate: '2027-03-31', projectLeadResourceID: 12, estimatedHours: 40, projectType: 5,
  },
  phase: { projectID: 66, title: 'Discovery', description: 'First phase', startDate: '2027-01-04', dueDate: '2027-01-31', estimatedHours: 8 },
  task: {
    projectID: 66, title: 'Build it', description: 'Do the work', status: 1, assignedResourceID: 12, estimatedHours: 4,
    taskType: 2, startDateTime: '2027-01-05T09:00:00Z', endDateTime: '2027-01-05T13:00:00Z',
    assignedResourceRoleID: 7, billingCodeID: 101, departmentID: 3, isTaskBillable: true, phaseID: 4,
  },
  contract: Object.fromEntries([
    ['companyID', 900], ['contractName', 'Example Managed Contract'], ['contractType', 7], ['contractCategory', 9],
    ['startDate', '2027-01-01'], ['endDate', '2027-12-31'], ['contactID', 77], ['contractNumber', 'C-1'],
    ['contractPeriodType', 3], ['description', 'Notes'], ['estimatedCost', 10], ['estimatedHours', 20], ['estimatedRevenue', 30],
    ['setupFee', 5], ['overageBillingRate', 150], ['serviceLevelAgreementID', 2], ['purchaseOrderNumber', 'PO-1'],
    ['opportunityID', 31], ['billingPreference', 1], ['billToCompanyID', 901], ['billToCompanyContactID', 78],
    ['exclusionContractID', 41], ['isDefaultContract', true], ['internalCurrencySetupFee', 5],
    ['internalCurrencyOverageBillingRate', 150], ['organizationalLevelAssociationID', 6], ['contractExclusionSetID', 7],
    ['renewedContractID', 40], ['setupFeeBillingCodeID', 8], ['status', 1], ['timeReportingRequiresStartAndStopTimes', 0],
  ]),
  contractService: {
    contractID: 41, serviceID: 8, unitPrice: 25, unitCost: 10, quoteItemID: 5, internalCurrencyUnitPrice: 25,
    adjustedPrice: 24, invoiceDescription: 'Managed seat',
  },
  serviceCall: {
    description: 'Site visit', status: 1, startDateTime: '2027-01-05T09:00:00Z', endDateTime: '2027-01-05T11:00:00Z',
    companyID: 900, companyLocationID: 55, complete: false,
  },
  expenseReport: { name: 'Example Expenses', description: 'January', submitterId: 12, weekEndingDate: '2027-01-10' },
  expenseItem: {
    expenseReportId: 70, description: 'Parking', expenseDate: '2027-01-05', expenseCategory: 3, amount: 12.5, companyID: 900,
    haveReceipt: true, isBillableToCompany: false, isReimbursable: true, paymentType: 10,
  },
  ticketCharge: {
    ticketID: 1234, name: 'Cable', description: 'Cat6 run', chargeType: 4, unitQuantity: 2, unitPrice: 30, unitCost: 12,
    datePurchased: '2027-01-05', productID: 4400, billingCodeID: 8, billableToAccount: true, status: 1,
  },
};

const KIND_NAMES: Record<RecordKind, string> = {
  opportunity: 'opportunity', quote: 'quote', quoteItem: 'quote_item', project: 'project', phase: 'phase', task: 'task',
  contract: 'contract', contractService: 'contract_service', serviceCall: 'service_call', expenseReport: 'expense_report',
  expenseItem: 'expense_item', ticketCharge: 'ticket_charge',
};

const toolFor = (name: string) => TOOL_DEFINITIONS.find((t) => t.name === name);

describe('registration', () => {
  it('covers exactly the twelve record kinds', () => {
    expect(RECORD_KINDS.sort()).toEqual(Object.keys(KIND_NAMES).sort());
  });

  describe.each(RECORD_KINDS.map((k) => [k]))('%s', (kind) => {
    const preview = `autotask_preview_${KIND_NAMES[kind]}`;
    const create = `autotask_create_${KIND_NAMES[kind]}`;

    it('has a read-only preview tool with the confirm card, taking the create tool arguments and none required', () => {
      const p = toolFor(preview)!;
      const c = toolFor(create)!;
      expect(PREVIEW_TOOL_FOR_KIND[kind]).toBe(preview);
      expect(CREATE_TOOL_FOR_KIND[kind]).toBe(create);
      expect(p.annotations?.readOnlyHint).toBe(true);
      expect(p._meta?.['ui/resourceUri']).toBe('ui://autotask/confirm-card.html');
      expect(p.inputSchema.properties).toEqual(c.inputSchema.properties);
      expect(p.inputSchema.required).toEqual([]);
    });

    it('points the create tool at the preview', () => {
      expect(toolFor(create)!.description).toContain(`autotask_preview_${KIND_NAMES[kind]} first`);
    });

    it('lists the preview next to the create tool in a category', () => {
      const cat = Object.values(TOOL_CATEGORIES).find((c) => c.tools.includes(create))!;
      expect(cat.tools).toContain(preview);
    });

    it('the confirm payload keys match the create tool schema, and the required ones match too', () => {
      const c = toolFor(create)!;
      expect([...RECORD_ARG_KEYS[kind]].sort()).toEqual(Object.keys(c.inputSchema.properties).sort());
      expect(RECORD_REQUIRED[kind].map(([k]) => k).sort()).toEqual([...(c.inputSchema.required as string[])].sort());
    });
  });
});

describe('preview drafts', () => {
  const kinds = RECORD_KINDS.map((k) => [k] as [RecordKind]);

  it.each(kinds)('%s: the test supplies every argument the create tool accepts', (kind) => {
    expect(Object.keys(FULL[kind]).sort()).toEqual([...RECORD_ARG_KEYS[kind]].sort());
  });

  it.each(kinds)('%s: every supplied argument is in some row\'s keys, nothing is written, and the card sends them all', async (kind) => {
    const { service, writes } = fakeService();
    const draft = await buildRecordDraft(kind, { ...FULL[kind] }, deps(service));
    const shown = new Set(draft._card.rows.flatMap((r) => r.keys));
    expect(Object.keys(FULL[kind]).filter((k) => !shown.has(k))).toEqual([]);
    expect(writes).toEqual([]);
    expect(draft.kind).toBe(kind);
    expect(draft._card.createTool).toBe(CREATE_TOOL_FOR_KIND[kind]);
    expect(draft._card.fieldProblems).toBeUndefined();
    expect(buildConfirmPayload(kind, { ...draft.args, stray: 1 })).toEqual(FULL[kind]);
    expect(blockingProblems(kind, FULL[kind])).toEqual([]);
  });

  it.each(kinds)('%s: an empty preview lists what Autotask requires and what the tool requires', async (kind) => {
    const { service } = fakeService();
    const draft = await buildRecordDraft(kind, {}, deps(service));
    expect(draft._card.rows).toEqual([]);
    expect(draft.errors.length).toBeGreaterThan(0);
    expect(blockingProblems(kind, {})).toHaveLength(RECORD_REQUIRED[kind].length);
    expect(formatPreviewText(draft)).toMatch(/CONFIRM WILL FAIL|Autotask would reject/);
  });

  it.each(kinds)('%s: says so when field information is unavailable, and invents no rules', async (kind) => {
    const { service } = fakeService();
    const failing = new RequiredFieldsChecker(async () => { throw new Error('down'); }, logger);
    const draft = await buildRecordDraft(kind, { ...FULL[kind] }, { service, picklists: picklists as any, logger, requiredFields: failing });
    expect(draft.fieldCheck?.checked).toBe(false);
    expect(draft.warnings.join(' ')).toMatch(/Could not check required fields/);
  });

  it('resolves names for the obvious ids', async () => {
    const { service } = fakeService();
    const rows = (d: any) => Object.fromEntries(d._card.rows.map((r: any) => [r.label, r.value]));
    expect(rows(await buildRecordDraft('opportunity', FULL.opportunity!, deps(service)))).toMatchObject({
      Company: 'Acme Test Co', Contact: 'Sam Sample', Owner: 'Alex Example', Status: 'Active (1)', Stage: 'Qualified (5)',
    });
    expect(rows(await buildRecordDraft('ticketCharge', FULL.ticketCharge!, deps(service)))).toMatchObject({
      Ticket: 'T20260101.0001 - Example ticket', Product: 'Example Product', 'Charge type': 'Operational (4)',
    });
    expect(rows(await buildRecordDraft('phase', FULL.phase!, deps(service)))).toMatchObject({ Project: 'Example Rollout' });
    expect(rows(await buildRecordDraft('contractService', FULL.contractService!, deps(service)))).toMatchObject({
      Contract: 'Example Managed Contract', Service: 'Example Service',
    });
    expect(rows(await buildRecordDraft('expenseItem', FULL.expenseItem!, deps(service)))).toMatchObject({
      'Expense report': 'Example Expenses', Category: 'Travel (3)',
    });
    expect(rows(await buildRecordDraft('serviceCall', FULL.serviceCall!, deps(service)))).toMatchObject({ Location: 'Head Office' });
  });

  it('omits rows for arguments not supplied', async () => {
    const { service } = fakeService();
    const draft = await buildRecordDraft('phase', { projectID: 66, title: 'Discovery' }, deps(service));
    expect(draft._card.rows.map((r) => r.label)).toEqual(['Project', 'Title']);
  });

  it('shows a plain row for an argument no spec row covers', async () => {
    const { service } = fakeService();
    const draft = await buildRecordDraft('quote', { companyID: 900, name: 'Q' }, deps(service));
    expect(draft._card.rows.flatMap((r) => r.keys).sort()).toEqual(['companyID', 'name']);
  });

  it('flags an id that does not exist, and an unreadable lookup shows the raw id', async () => {
    const missing = fakeService({ getProject: jest.fn(async () => null) });
    const d1 = await buildRecordDraft('task', { ...FULL.task }, deps(missing.service));
    expect(d1.errors).toContain('Project 66 was not found.');
    expect(d1._card.rows.find((r) => r.label === 'Project')!.value).toBe('ID 66 (not found)');
    const broken = fakeService({ getProject: jest.fn(async () => { throw new Error('boom'); }) });
    const d2 = await buildRecordDraft('task', { ...FULL.task }, deps(broken.service));
    expect(d2.errors.join(' ')).not.toMatch(/not found/);
    expect(d2._card.rows.find((r) => r.label === 'Project')!.value).toBe('ID 66');
  });

  describe('required fields and picklists, from Autotask itself', () => {
    it('opportunity: reports a field Autotask requires that the arguments leave out, but not ones the create call defaults', async () => {
      const { service } = fakeService();
      const { startDate, ...rest } = FULL.opportunity!;
      void startDate;
      const draft = await buildRecordDraft('opportunity', { ...rest, probability: undefined, amount: undefined, cost: undefined }, deps(service));
      expect(draft._card.fieldProblems).toEqual(['Missing required field: Start Date (startDate).']);
    });

    it('opportunity: reports the owner under Autotask\'s own field name and label', async () => {
      const { service } = fakeService();
      const { ownerResourceId, ...rest } = FULL.opportunity!;
      void ownerResourceId;
      const draft = await buildRecordDraft('opportunity', rest, deps(service));
      expect(draft._card.fieldProblems).toEqual(['Missing required field: Owner (ownerResourceID).']);
    });

    it.each([
      ['opportunity', { stage: 6 }, 'Stage', 'inactive'],
      ['opportunity', { status: 9 }, 'Status', 'not in the picklist'],
      ['expenseItem', { expenseCategory: 4 }, 'Expense Category', 'inactive'],
      ['ticketCharge', { chargeType: 77 }, 'Charge Type', 'not in the picklist'],
      ['serviceCall', { status: 8 }, 'Status', 'not in the picklist'],
      ['task', { taskType: 3 }, 'Task Type', 'not in the picklist'],
    ] as Array<[RecordKind, Record<string, unknown>, string, string]>)('%s %j: rejects an invalid picklist value', async (kind, patch, label, reason) => {
      const { service } = fakeService();
      const draft = await buildRecordDraft(kind, { ...FULL[kind], ...patch }, deps(service));
      expect(draft._card.fieldProblems?.join(' ')).toContain(label);
      expect(draft._card.fieldProblems?.join(' ')).toContain(reason);
      expect(formatPreviewText(draft)).toMatch(/CONFIRM WILL FAIL/);
    });

    it('expense item: the create call\'s defaults mean Autotask\'s other required fields are not reported', async () => {
      const { service } = fakeService();
      const draft = await buildRecordDraft('expenseItem', {
        expenseReportId: 70, description: 'Parking', expenseDate: '2027-01-05', expenseCategory: 3, amount: 12.5,
      }, deps(service));
      expect(draft._card.fieldProblems).toBeUndefined();
      expect(draft.warnings.join(' ')).toMatch(/recorded as internal \(company 0\)/);
    });

    it('expense item: Autotask\'s amount field is judged on the amount argument', async () => {
      const { service } = fakeService();
      const draft = await buildRecordDraft('expenseItem', {
        expenseReportId: 70, description: 'Parking', expenseDate: '2027-01-05', expenseCategory: 3,
      }, deps(service));
      expect(draft._card.fieldProblems).toEqual(['Missing required field: Expense Currency Expense Amount (expenseCurrencyExpenseAmount).']);
    });

    it('project: the dates become startDateTime and endDateTime, so they satisfy Autotask\'s requirement', async () => {
      const { service } = fakeService();
      const without = await buildRecordDraft('project', { companyID: 900, projectName: 'P', status: 1, projectType: 5 }, deps(service));
      expect(without._card.fieldProblems?.sort()).toEqual([
        'Missing required field: End Date Time (endDateTime).', 'Missing required field: Start Date Time (startDateTime).',
      ]);
      const withDates = await buildRecordDraft('project', { companyID: 900, projectName: 'P', status: 1, projectType: 5, startDate: '2027-01-04', endDate: '2027-02-04' }, deps(service));
      expect(withDates._card.fieldProblems).toBeUndefined();
    });

    it('quote: the locations the create call fills from the company are not reported', async () => {
      const { service } = fakeService();
      const draft = await buildRecordDraft('quote', { companyID: 900 }, deps(service));
      expect(draft._card.fieldProblems).toBeUndefined();
    });

    it('quote item: the item type and period are worked out, and a referenced line is named by Autotask', async () => {
      const { service } = fakeService();
      const draft = await buildRecordDraft('quoteItem', { quoteId: 55, quantity: 1, productID: 4400 }, deps(service));
      expect(draft._card.fieldProblems).toBeUndefined();
      expect(draft.warnings).toEqual([]);
      const bare = await buildRecordDraft('quoteItem', { quoteId: 55, quantity: 1, name: 'Misc' }, deps(service));
      expect(bare.warnings.join(' ')).toMatch(/cost-type item/);
    });

    it('quote item: warns when more than one reference is set', async () => {
      const { service } = fakeService();
      const draft = await buildRecordDraft('quoteItem', { quoteId: 55, quantity: 1, serviceID: 8, productID: 4400 }, deps(service));
      expect(draft.warnings.join(' ')).toMatch(/exactly one of serviceID, productID and serviceBundleID/);
    });

    it('expense report: Autotask\'s weekEnding is judged on the weekEndingDate argument', async () => {
    const { service } = fakeService();
    const without = await buildRecordDraft('expenseReport', { name: 'N', submitterId: 12 }, deps(service));
    expect(without._card.fieldProblems).toEqual(['Missing required field: Week Ending (weekEnding).']);
    const withDate = await buildRecordDraft('expenseReport', { name: 'N', submitterId: 12, weekEndingDate: '2027-01-10' }, deps(service));
    expect(withDate._card.fieldProblems).toBeUndefined();
  });

  it('reports a field Autotask does not have', async () => {
      const { service } = fakeService();
      const draft = await buildRecordDraft('ticketCharge', { ticketID: 1, name: 'N', chargeType: 4, bogus: 1 } as any, deps(service));
      // bogus is not a create argument, so it is dropped; the preview sends only the tool's own keys.
      expect(draft.args).toEqual({ ticketID: 1, name: 'N', chargeType: 4 });
      const meta = META.TicketCharges!;
      META.TicketCharges = meta.filter((x) => x.name !== 'isBillableToCompany');
      try {
        const d2 = await buildRecordDraft('ticketCharge', { ticketID: 1, name: 'N', chargeType: 4, billableToAccount: true }, deps(service));
        expect(d2._card.fieldProblems).toEqual(['Unknown field: isBillableToCompany is not a field Autotask has on this record.']);
      } finally {
        META.TicketCharges = meta;
      }
    });
  });

  describe('argument review', () => {
    it.each([
      ['project', { ...FULL.project, startDate: '2027-04-01' }, 'The end date is before the start date.'],
      ['phase', { ...FULL.phase, startDate: '2027-02-01' }, 'The due date is before the start date.'],
      ['task', { ...FULL.task, endDateTime: '2027-01-05T08:00:00Z' }, 'The end is before the start.'],
      ['serviceCall', { ...FULL.serviceCall, endDateTime: '2027-01-05T08:00:00Z' }, 'The end is before the start.'],
      ['contract', { ...FULL.contract, endDate: '2026-12-31' }, 'The end date is before the start date.'],
      ['quote', { ...FULL.quote, expirationDate: '2026-12-01' }, 'The expiration date is before the effective date.'],
      ['opportunity', { ...FULL.opportunity, projectedCloseDate: '2027-01-01' }, 'The projected close date is before the start date.'],
    ] as Array<[RecordKind, Record<string, unknown>, string]>)('%s: flags dates in the wrong order', async (kind, args, message) => {
      const { service } = fakeService();
      const draft = await buildRecordDraft(kind, args, deps(service));
      expect(draft.errors).toContain(message);
    });
  });

  it('is unchanged when no checker is supplied', async () => {
    const { service } = fakeService();
    const draft = await buildRecordDraft('phase', { projectID: 66, title: 'Discovery' }, deps(service, false));
    expect(draft.fieldCheck).toBeUndefined();
    expect(draft.errors).toEqual([]);
  });
});

describe('the confirm payload', () => {
  it('describes a created record by its title where it has one, else by id', () => {
    expect(describeRecordCreated('opportunity', 12, { title: 'Example Deal' })).toBe('Opportunity created: Example Deal (ID 12).');
    expect(describeRecordCreated('contractService', 5, {})).toBe('Contract service created (ID 5).');
  });

  it.each(RECORD_KINDS.map((k) => [k] as [RecordKind]))('%s: Confirm is blocked until every required argument is present', (kind) => {
    for (const [key] of RECORD_REQUIRED[kind]) {
      const { [key]: _omitted, ...rest } = FULL[kind]!;
      void _omitted;
      expect(blockingProblems(kind, rest)).toHaveLength(1);
    }
  });
});

describe('create payloads use Autotask\'s field names', () => {
  it('service call: complete is sent as isComplete (1 or 0), never as complete', () => {
    expect(serviceCallCreatePayload({ description: 'd', complete: true })).toEqual({ description: 'd', isComplete: 1 });
    expect(serviceCallCreatePayload({ complete: false })).toEqual({ isComplete: 0 });
    expect(serviceCallCreatePayload({ description: 'd' })).toEqual({ description: 'd' });
    expect(Object.keys(serviceCallCreatePayload({ complete: true }))).not.toContain('complete');
  });

  it('ticket charge: billableToAccount is sent as isBillableToCompany, never as billableToAccount', () => {
    expect(ticketChargeCreatePayload({ name: 'n', billableToAccount: true })).toEqual({ name: 'n', isBillableToCompany: true });
    expect(ticketChargeCreatePayload({ name: 'n', billableToAccount: false })).toEqual({ name: 'n', isBillableToCompany: false });
    expect(ticketChargeCreatePayload({ name: 'n' })).toEqual({ name: 'n' });
  });

  it.each([
    ['autotask_create_service_call', 'createServiceCall', { description: 'd', startDateTime: 'a', endDateTime: 'b', companyID: 1, complete: true }, { isComplete: 1 }, 'complete'],
    ['autotask_create_ticket_charge', 'createTicketCharge', { ticketID: 1, name: 'n', chargeType: 1, billableToAccount: true }, { isBillableToCompany: true }, 'billableToAccount'],
  ] as const)('%s hands the service the mapped payload', async (tool, method, args, expected, dropped) => {
    const service = new AutotaskService(config, logger);
    const spy = jest.spyOn(service, method as any).mockResolvedValue(5 as never);
    const handler = new AutotaskToolHandler(service, logger);
    const result = await handler.callTool(tool, { ...args });
    expect(result.isError).toBeFalsy();
    const sent = spy.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent).toMatchObject(expected);
    expect(sent).not.toHaveProperty(dropped);
    jest.restoreAllMocks();
  });
});

describe('previews through the tool handler', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns the card in _meta and a text that leads with the failure, and calls no create', async () => {
    const service = new AutotaskService(config, logger);
    jest.spyOn(service as any, 'ensureClient').mockRejectedValue(new Error('no network in tests'));
    jest.spyOn(service, 'getFieldInfo').mockImplementation(async (e: string) => META[e] ?? []);
    jest.spyOn(service, 'getProject').mockResolvedValue({ projectName: 'Example Rollout' } as any);
    const created = jest.spyOn(service, 'createPhase');
    const handler = new AutotaskToolHandler(service, logger);
    const result = await handler.callTool('autotask_preview_phase', { projectID: 66 });
    expect(result.isError).toBeFalsy();
    const card = (result._meta as any)['itsl/card'];
    expect(card.kind).toBe('phase');
    expect(card.createTool).toBe('autotask_create_phase');
    expect(card.fieldProblems).toEqual(['Missing required field: Title (title).']);
    expect(result.content[0]!.text).toMatch(/CONFIRM WILL FAIL/);
    expect(result.content[0]!.text).toMatch(/phase/);
    expect(created).not.toHaveBeenCalled();
  });

  it.each(RECORD_KINDS.map((k) => [k] as [RecordKind]))('%s: the preview is dispatched and reaches the builder', async (kind) => {
    const service = new AutotaskService(config, logger);
    jest.spyOn(service as any, 'ensureClient').mockRejectedValue(new Error('no network in tests'));
    jest.spyOn(service, 'getFieldInfo').mockImplementation(async (e: string) => META[e] ?? []);
    const handler = new AutotaskToolHandler(service, logger);
    const result = await handler.callTool(PREVIEW_TOOL_FOR_KIND[kind], {});
    expect(result.isError).toBeFalsy();
    expect((result._meta as any)['itsl/card'].kind).toBe(kind);
  });
});
