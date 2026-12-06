// Required fields and custom fields come from Autotask's own field info and UDF
// definitions: previews apply picklist defaults or fail with every problem
// listed, create tools refuse the same problems before any POST, and the card
// marks required fields so it never offers "Autotask default" for them.
// Invented data only.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')),
  },
}));

import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { PicklistCache, type FieldInfo, type UdfDefinition } from '../src/services/picklist.cache';
import { buildTicketDraft, buildTimeEntryDraft } from '../src/handlers/confirm.builder';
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

function field(name: string, extra: Partial<FieldInfo> = {}): FieldInfo {
  return {
    name, dataType: 'string', isRequired: false, isReadOnly: false, isQueryable: true,
    isReference: false, isPickList: false, ...extra,
  };
}
const pv = (value: string, label: string, isDefaultValue = false) => ({ value, label, isDefaultValue, isActive: true });

const TICKET_FIELDS: FieldInfo[] = [
  field('id', { isRequired: true, isReadOnly: true }),
  field('createDate', { isRequired: true, isReadOnly: true }),
  field('companyID', { isRequired: true }),
  field('title', { isRequired: true }),
  field('dueDateTime', { isRequired: true }),
  field('status', { isRequired: true, isPickList: true, picklistValues: [pv('1', 'New', true), pv('5', 'Complete')] }),
  field('priority', { isRequired: true, isPickList: true, picklistValues: [pv('1', 'High'), pv('2', 'Medium', true)] }),
  field('queueID', { isPickList: true, picklistValues: [pv('30', 'Help Desk')] }),
];

const TIME_FIELDS: FieldInfo[] = [
  field('id', { isRequired: true, isReadOnly: true }),
  field('resourceID', { isRequired: true }),
  field('dateWorked', { isRequired: true }),
  field('hoursWorked', { isRequired: true }),
  field('ticketID'),
  field('billingCodeID'),
];

const UDFS: UdfDefinition[] = [
  { name: 'Site Code', isRequired: false, isActive: true },
  { name: 'Asset Tag', isRequired: false, isActive: true },
  { name: 'Retired Field', isRequired: false, isActive: false },
];

const withoutDefaults = (fields: FieldInfo[], names: string[]) =>
  fields.map((f) =>
    names.includes(f.name)
      ? { ...f, picklistValues: f.picklistValues?.map((v) => ({ ...v, isDefaultValue: false })) }
      : f,
  );

function makeHandler(opts: { ticketFields?: FieldInfo[]; timeFields?: FieldInfo[]; udfs?: UdfDefinition[] } = {}) {
  const service = new AutotaskService(config, logger);
  jest.spyOn(service as any, 'ensureClient').mockRejectedValue(new Error('no network in tests'));
  jest.spyOn(service, 'getCompany').mockResolvedValue({ companyName: 'Acme Test Co' } as any);
  jest.spyOn(service, 'getResource').mockResolvedValue({ firstName: 'Alex', lastName: 'Example' } as any);
  jest.spyOn(service, 'getTicket').mockResolvedValue({ id: 5001, ticketNumber: 'T1', title: 'x', assignedResourceID: 12, assignedResourceRoleID: 7 } as any);
  jest.spyOn(service, 'searchResourceRoles').mockResolvedValue([{ roleID: 7, roleName: 'Help Desk' }] as any);
  jest.spyOn(service, 'getWorkTypeBillingCodes').mockResolvedValue([{ id: 101, name: 'Remote Support' }]);
  jest.spyOn(service, 'getInternalBillingCodeNames').mockResolvedValue(['Training']);
  jest.spyOn(service, 'searchTimeEntries').mockResolvedValue([]);
  const fieldInfo = jest.spyOn(service, 'getFieldInfo').mockImplementation(async (entity: string) =>
    (entity === 'Tickets' ? opts.ticketFields ?? TICKET_FIELDS : opts.timeFields ?? TIME_FIELDS) as any,
  );
  const udfInfo = jest.spyOn(service, 'getUdfDefinitions').mockResolvedValue(opts.udfs ?? UDFS);
  const createTicket = jest.spyOn(service, 'createTicket').mockResolvedValue(777 as any);
  const createTimeEntry = jest.spyOn(service, 'createTimeEntry').mockResolvedValue(888 as any);
  const fetchSpy = jest.spyOn(global, 'fetch' as any).mockRejectedValue(new Error('no HTTP in tests'));
  return { service, handler: new AutotaskToolHandler(service, logger), fieldInfo, udfInfo, createTicket, createTimeEntry, fetchSpy };
}

afterEach(() => jest.restoreAllMocks());

const card = (r: any) => (r._meta as any)['itsl/card'];
const errorText = (r: any) => JSON.parse(r.content[0].text).error as string;

const TICKET_ARGS = {
  companyID: 900, title: 'Printer offline', description: 'Prints blank pages',
  dueDateTime: '2026-12-10T17:00:00Z',
};

describe('ticket preview: required fields', () => {
  it('applies a missing status and priority from the picklist default, shows them, and sends them on create', async () => {
    const { handler } = makeHandler();
    const result = await handler.callTool('autotask_preview_ticket', { ...TICKET_ARGS });
    expect(result.isError).toBeFalsy();
    const c = card(result);
    expect(c.args.status).toBe(1);
    expect(c.args.priority).toBe(2);
    // Shown as real values, not "Autotask default".
    expect(c.options.status).toEqual([{ id: 1, name: 'New' }, { id: 5, name: 'Complete' }]);
    expect(result.content[0].text).toMatch(/Status: New/);
    expect(result.content[0].text).toMatch(/Priority: Medium/);
    expect(result.content[0].text).not.toMatch(/Autotask default/);
    // What the card sends is what the preview showed.
    expect(result.content[0].text).toContain('"status":1');
  });

  it('marks required fields on the card and offers no "Autotask default" for them', async () => {
    const { handler } = makeHandler();
    const c = card(await handler.callTool('autotask_preview_ticket', { ...TICKET_ARGS }));
    expect(c.required).toEqual(expect.arrayContaining(['companyID', 'title', 'dueDateTime', 'status', 'priority']));
    expect(c.required).not.toContain('id');
    expect(c.required).not.toContain('createDate');
    expect(c.required).not.toContain('queueID');
    for (const list of [c.options.status, c.options.priority]) {
      expect(list.some((o: any) => o.id === null)).toBe(false);
    }
  });

  it('keeps "Autotask default" where the field is optional', async () => {
    const optional = TICKET_FIELDS.map((f) => (f.name === 'priority' ? { ...f, isRequired: false } : f));
    const { handler } = makeHandler({ ticketFields: optional });
    const c = card(await handler.callTool('autotask_preview_ticket', { ...TICKET_ARGS }));
    expect(c.options.priority[0]).toEqual({ id: null, name: 'Autotask default' });
    expect(c.options.status.some((o: any) => o.id === null)).toBe(false);
    expect(c.args.priority).toBeUndefined();
  });

  it('fails the preview listing every required field that has no default', async () => {
    const { handler } = makeHandler({ ticketFields: withoutDefaults(TICKET_FIELDS, ['status', 'priority']) });
    const result = await handler.callTool('autotask_preview_ticket', { ...TICKET_ARGS });
    expect(result.isError).toBe(true);
    const text = errorText(result);
    expect(text).toMatch(/Missing required field "status"/);
    expect(text).toMatch(/Missing required field "priority"/);
    expect(text).toMatch(/1 = New, 5 = Complete/);
    expect(text).toMatch(/call autotask_preview_ticket again/);
  });

  it('does not hard-code New: only the flagged value is applied', async () => {
    const flipped = TICKET_FIELDS.map((f) =>
      f.name === 'status'
        ? { ...f, picklistValues: [pv('1', 'New'), pv('5', 'Complete', true)] }
        : f,
    );
    const { handler } = makeHandler({ ticketFields: flipped });
    const c = card(await handler.callTool('autotask_preview_ticket', { ...TICKET_ARGS }));
    expect(c.args.status).toBe(5);
  });

  it('leaves fields the card already checks (a missing due date) to the card', async () => {
    const { handler } = makeHandler();
    const { dueDateTime: _drop, ...noDue } = TICKET_ARGS;
    const result = await handler.callTool('autotask_preview_ticket', noDue);
    expect(result.isError).toBeFalsy();
    expect(card(result).errors.join(' ')).toMatch(/due date is required/);
  });
});

describe('ticket preview: custom fields', () => {
  it('fails on an unknown UDF name, naming it and listing the valid ones', async () => {
    const { handler } = makeHandler();
    const result = await handler.callTool('autotask_preview_ticket', {
      ...TICKET_ARGS, userDefinedFields: [{ name: 'Changed Date', value: '2026-12-01' }],
    });
    expect(result.isError).toBe(true);
    const text = errorText(result);
    expect(text).toMatch(/Unknown custom field: "Changed Date"/);
    expect(text).toContain('Site Code, Asset Tag');
    expect(text).not.toContain('Retired Field');
  });

  it('fails on a required UDF that is missing', async () => {
    const { handler } = makeHandler({ udfs: [{ name: 'Site Code', isRequired: true, isActive: true }] });
    const result = await handler.callTool('autotask_preview_ticket', { ...TICKET_ARGS });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/Custom field "Site Code" is required/);
  });

  it('accepts a valid UDF, in Autotask\'s own spelling', async () => {
    const { handler } = makeHandler();
    const result = await handler.callTool('autotask_preview_ticket', {
      ...TICKET_ARGS, userDefinedFields: [{ name: 'site code', value: 'A1' }],
    });
    expect(result.isError).toBeFalsy();
    expect(card(result).args.userDefinedFields).toEqual([{ name: 'Site Code', value: 'A1' }]);
  });

  it('reports missing fields and unknown UDFs together', async () => {
    const { handler } = makeHandler({ ticketFields: withoutDefaults(TICKET_FIELDS, ['status']) });
    const result = await handler.callTool('autotask_preview_ticket', {
      ...TICKET_ARGS, userDefinedFields: [{ name: 'Nope', value: 'x' }],
    });
    const text = errorText(result);
    expect(text).toMatch(/"status"/);
    expect(text).toMatch(/"Nope"/);
  });
});

describe('autotask_create_ticket checks before the POST', () => {
  it('refuses a call that skipped the preview and lacks a required field, with no POST', async () => {
    const { handler, createTicket, fetchSpy } = makeHandler();
    const result = await handler.callTool('autotask_create_ticket', { ...TICKET_ARGS, priority: 2 });
    expect(result.isError).toBe(true);
    const text = errorText(result);
    expect(text).toMatch(/Missing required field "status"/);
    expect(text).toMatch(/default is New \(1\)/);
    expect(createTicket).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses an unknown UDF, with no POST', async () => {
    const { handler, createTicket } = makeHandler();
    const result = await handler.callTool('autotask_create_ticket', {
      ...TICKET_ARGS, status: 1, priority: 2, userDefinedFields: [{ name: 'Changed Date', value: 'x' }],
    });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/Unknown custom field: "Changed Date"/);
    expect(createTicket).not.toHaveBeenCalled();
  });

  it('creates when everything Autotask requires is present', async () => {
    const { handler, createTicket } = makeHandler();
    const result = await handler.callTool('autotask_create_ticket', {
      ...TICKET_ARGS, status: 1, priority: 2, userDefinedFields: [{ name: 'Site Code', value: 'A1' }],
    });
    expect(result.isError).toBeFalsy();
    expect(createTicket).toHaveBeenCalledTimes(1);
    expect((createTicket.mock.calls[0] as any[])[0].userDefinedFields).toEqual([{ name: 'Site Code', value: 'A1' }]);
  });

  it('still creates when the field lookups are unavailable (Autotask validates)', async () => {
    const { handler, createTicket, fieldInfo, udfInfo } = makeHandler();
    fieldInfo.mockRejectedValue(new Error('429'));
    udfInfo.mockRejectedValue(new Error('429'));
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const result = await handler.callTool('autotask_create_ticket', { ...TICKET_ARGS });
    expect(result.isError).toBeFalsy();
    expect(createTicket).toHaveBeenCalledTimes(1);
    // Fail-open is visible: entity and error message, no record data.
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => /field info for Tickets unavailable.*429/.test(l))).toBe(true);
    expect(lines.some((l) => /UDF definitions for Tickets unavailable.*429/.test(l))).toBe(true);
    expect(lines.join(' ')).not.toContain('Printer offline');
  });
});

describe('time entry', () => {
  const ENTRY = {
    ticketID: 5001, resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: 'Fixed it',
  };

  it('preview: offers "Autotask default" for work type while billingCodeID is optional', async () => {
    const { handler } = makeHandler();
    const c = card(await handler.callTool('autotask_preview_time_entry', { ...ENTRY }));
    expect(c.required).toEqual(expect.arrayContaining(['resourceID', 'dateWorked', 'hoursWorked']));
    expect(c.required).not.toContain('billingCodeID');
    expect(c.options.workType[0]).toEqual({ id: null, name: 'Autotask default' });
  });

  it('preview: drops "Autotask default" when Autotask requires a work type, and fails if none is given', async () => {
    const required = TIME_FIELDS.map((f) => (f.name === 'billingCodeID' ? { ...f, isRequired: true } : f));
    const { handler } = makeHandler({ timeFields: required });
    const missing = await handler.callTool('autotask_preview_time_entry', { ...ENTRY });
    expect(missing.isError).toBe(true);
    expect(errorText(missing)).toMatch(/Missing required field "billingCodeID"/);

    const given = await handler.callTool('autotask_preview_time_entry', { ...ENTRY, billingCodeID: 101 });
    expect(given.isError).toBeFalsy();
    expect(card(given).required).toContain('billingCodeID');
    expect(card(given).options.workType.some((o: any) => o.id === null)).toBe(false);
  });

  it('preview: applies a required picklist default into the draft', async () => {
    const fields = [
      ...TIME_FIELDS.filter((f) => f.name !== 'billingCodeID'),
      field('billingCodeID', { isRequired: true, isPickList: true, picklistValues: [pv('101', 'Remote Support', true)] }),
    ];
    const { handler } = makeHandler({ timeFields: fields });
    const result = await handler.callTool('autotask_preview_time_entry', { ...ENTRY });
    expect(result.isError).toBeFalsy();
    expect(card(result).args.billingCodeID).toBe(101);
  });

  it('preview: a required field the user must supply fails, listing it', async () => {
    const fields = [...TIME_FIELDS, field('summaryNotes', { isRequired: true }), field('internalNotes', { isRequired: true })];
    const { handler } = makeHandler({ timeFields: fields });
    const result = await handler.callTool('autotask_preview_time_entry', { ...ENTRY });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/Missing required field "internalNotes"/);
    expect(errorText(result)).not.toMatch(/summaryNotes/);
  });

  it('create: refuses a missing required field with no POST', async () => {
    const required = TIME_FIELDS.map((f) => (f.name === 'billingCodeID' ? { ...f, isRequired: true } : f));
    const { handler, createTimeEntry, fetchSpy } = makeHandler({ timeFields: required });
    const result = await handler.callTool('autotask_create_time_entry', { ...ENTRY, roleID: 7 });
    expect(result.isError).toBe(true);
    expect(errorText(result)).toMatch(/Missing required field "billingCodeID"/);
    expect(errorText(result)).toMatch(/call autotask_preview_time_entry again/);
    expect(createTimeEntry).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('create: goes ahead when the required fields are present', async () => {
    const { handler, createTimeEntry } = makeHandler();
    const result = await handler.callTool('autotask_create_time_entry', { ...ENTRY, roleID: 7 });
    expect(result.isError).toBeFalsy();
    expect(createTimeEntry).toHaveBeenCalledTimes(1);
  });

  it('Regular Time is not asked for a role or a ticket work type', async () => {
    const fields = TIME_FIELDS.map((f) => (f.name === 'billingCodeID' ? { ...f, isRequired: true } : f));
    const { handler } = makeHandler({ timeFields: [...fields, field('roleID', { isRequired: true })] });
    const result = await handler.callTool('autotask_preview_time_entry', {
      resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: 'Training', category: 'Training',
    });
    expect(result.isError).toBeFalsy();
  });
});

describe('caching', () => {
  it('reads field info and UDF definitions once across two previews', async () => {
    const { handler, fieldInfo, udfInfo } = makeHandler();
    await handler.callTool('autotask_preview_ticket', { ...TICKET_ARGS });
    await handler.callTool('autotask_preview_ticket', { ...TICKET_ARGS, title: 'Another' });
    expect(fieldInfo.mock.calls.filter((c) => c[0] === 'Tickets')).toHaveLength(1);
    expect(udfInfo).toHaveBeenCalledTimes(1);
  });

  it('shares one request between concurrent callers and refetches after the TTL', async () => {
    const loader = jest.fn(async () => UDFS);
    const cache = new PicklistCache(logger, async () => [], loader, 1000);
    await Promise.all([cache.getUdfDefinitions('Tickets'), cache.getUdfDefinitions('Tickets')]);
    expect(loader).toHaveBeenCalledTimes(1);
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 2000;
      await cache.getUdfDefinitions('Tickets');
    } finally {
      Date.now = realNow;
    }
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('fetches fields and UDFs together, not one after the other', async () => {
    const order: string[] = [];
    const release: Array<() => void> = [];
    const gate = () => new Promise<void>((r) => release.push(r));
    const cache = new PicklistCache(
      logger,
      async () => { order.push('fields start'); await gate(); order.push('fields end'); return TICKET_FIELDS; },
      async () => { order.push('udfs start'); await gate(); order.push('udfs end'); return UDFS; },
    );
    const pending = buildTicketDraft({ ...TICKET_ARGS }, {
      service: { getCompany: async () => ({ companyName: 'Acme' }) } as any,
      picklists: cache,
      logger,
    });
    await new Promise((r) => setImmediate(r));
    expect(order).toEqual(['fields start', 'udfs start']);
    release.forEach((r) => r());
    await pending;
  });
});

describe('builders called directly', () => {
  it('buildTimeEntryDraft throws the validation error for a missing required field', async () => {
    const cache = new PicklistCache(logger, async () => [...TIME_FIELDS, field('internalNotes', { isRequired: true })]);
    const service = {
      getResource: async () => ({}), getTicket: async () => ({ id: 1, title: 't', assignedResourceID: 12, assignedResourceRoleID: 7 }),
      searchResourceRoles: async () => [], getWorkTypeBillingCodes: async () => [], searchTimeEntries: async () => [],
    } as any;
    await expect(
      buildTimeEntryDraft(
        { ticketID: 1, resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: 'x' },
        { service, picklists: cache, logger },
      ),
    ).rejects.toThrow(/internalNotes/);
  });
});

describe('the confirm card has no link UI', () => {
  it('has no openLink or clipboard call, open-ticket button, link CSS or webBase', async () => {
    // The bundled MCP App SDK defines an openLink method itself, so the page
    // is checked for the card's own link UI and the source for any call.
    const { CONFIRM_CARD_HTML } = await import('../src/generated/confirm-card-html');
    for (const re of [/Open ticket/, /link-fallback/, /autotask-link/, /webBase/, /writeText/]) {
      expect(CONFIRM_CARD_HTML).not.toMatch(re);
    }
    const source = require('fs').readFileSync(require('path').join(__dirname, '../ui/confirm-card.ts'), 'utf8');
    expect(source).not.toMatch(/openLink|clipboard|link-button|autotask-link|webBase/i);
  });

  it('draft cards carry no webBase', async () => {
    const { handler } = makeHandler();
    const c = card(await handler.callTool('autotask_preview_ticket', { ...TICKET_ARGS }));
    expect('webBase' in c).toBe(false);
  });
});
