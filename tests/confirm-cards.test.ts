// Confirmation cards: the preview tools, their draft builders and warnings,
// the card's confirm payload, and the ui:// resource. Fictional ids and names
// only.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')),
  },
}));

import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskResourceHandler } from '../src/handlers/resource.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { MCP_APP_RESOURCE_MIME } from '../src/handlers/card.builder';
import {
  CONFIRM_CARD_META,
  CONFIRM_CARD_RESOURCE_URI,
  buildTicketDraft,
  buildTimeEntryDraft,
  formatPreviewText,
  latestCalendarDate,
  timeEntryWarnings,
  type TimeEntryWarningInput,
} from '../src/handlers/confirm.builder';
import {
  TICKET_ARG_KEYS,
  TIME_ENTRY_ARG_KEYS,
  EDITABLE_KEYS,
  blockingProblems,
  buildConfirmPayload,
  otherFieldRows,
  buildTicketConfirmPayload,
  buildTimeEntryConfirmPayload,
  hoursBetween,
  parseCreateOutcome,
  endTimeAfter,
  localTimeOf,
  normaliseDateTime,
  timeRangeToUtc,
} from '../src/handlers/confirm-payload';
import { CONFIRM_CARD_HTML } from '../src/generated/confirm-card-html';
import { Logger } from '../src/utils/logger';
import { markUntrustedContent } from '../src/utils/untrusted-content';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');
const NOW = new Date('2026-12-05T00:00:00Z');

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

const PICKLISTS: Record<string, Array<{ value: string; label: string }>> = {
  'Tickets.status': [
    { value: '1', label: 'New' },
    { value: '5', label: 'Complete' },
  ],
  'Tickets.priority': [
    { value: '1', label: 'High' },
    { value: '2', label: 'Medium' },
  ],
  'Tickets.queueID': [{ value: '30', label: 'Help Desk' }],
};

const picklists = {
  getPicklistValues: jest.fn(async (entity: string, field: string) =>
    (PICKLISTS[`${entity}.${field}`] ?? []).map((v) => ({ ...v, isActive: true })),
  ),
};

/** A service whose reads are canned and whose every write throws. */
function fakeService(overrides: Record<string, any> = {}) {
  const writes: string[] = [];
  const reads: Record<string, any> = {
    getCompany: jest.fn(async () => ({ companyName: 'Acme Test Co' })),
    getContact: jest.fn(async () => ({ firstName: 'Sam', lastName: 'Sample' })),
    getResource: jest.fn(async () => ({ firstName: 'Alex', lastName: 'Example' })),
    getTicket: jest.fn(async () => ({
      id: 5001, ticketNumber: 'T20260101.0001', title: 'Printer offline', status: 1,
      assignedResourceID: 12, assignedResourceRoleID: 7,
    })),
    getTask: jest.fn(async () => null),
    searchResourceRoles: jest.fn(async () => [{ roleID: 7, roleName: 'Help Desk' }]),
    resolveRoleForResource: jest.fn(async () => 7),
    resolveResourceByName: jest.fn(async () => ({ id: 12, firstName: 'Alex', lastName: 'Example' })),
    resolveCallerResourceId: jest.fn(async () => 12),
    getWorkTypeBillingCodes: jest.fn(async () => [
      { id: 101, name: 'Remote Support' },
      { id: 102, name: 'Onsite Support' },
    ]),
    getInternalBillingCodeNames: jest.fn(async () => ['Internal Meeting', 'Training']),
    searchTimeEntries: jest.fn(async () => []),
    ...overrides,
  };
  const service = new Proxy(reads, {
    get(target, prop: string) {
      if (/^(create|update|delete)/.test(prop)) {
        return () => {
          writes.push(prop);
          throw new Error(`preview must not call ${prop}`);
        };
      }
      return target[prop];
    },
  }) as unknown as AutotaskService;
  return { service, reads, writes };
}

const deps = (service: AutotaskService) => ({ service, picklists: picklists as any, logger, now: NOW });

const TICKET_ARGS = {
  companyID: 900,
  title: 'Printer offline',
  description: 'Prints blank pages',
  contactID: 55,
  queueID: 30,
  status: 1,
  priority: 2,
  assignedResourceID: 12,
  assignedResourceRoleID: 7,
  dueDateTime: '2026-12-10T17:00:00Z',
};

// ---------------------------------------------------------------------------

describe('autotask_preview_ticket draft', () => {
  it('resolves names for company, contact, queue, resource and role', async () => {
    const { service } = fakeService();
    const draft = await buildTicketDraft({ ...TICKET_ARGS }, deps(service));
    const rows = Object.fromEntries(draft._card.rows.map((r) => [r.label, r.value]));
    expect(rows).toMatchObject({
      Company: 'Acme Test Co',
      Contact: 'Sam Sample',
      Queue: 'Help Desk',
      'Assigned resource': 'Alex Example',
      Role: 'Help Desk',
    });
    expect(draft.errors).toEqual([]);
  });

  it('returns args that are exactly the payload, and status/priority options with Autotask default first', async () => {
    const { service } = fakeService();
    const draft = await buildTicketDraft({ ...TICKET_ARGS }, deps(service));
    expect(draft.args).toEqual(TICKET_ARGS);
    expect(draft._card.options.status).toEqual([
      { id: null, name: 'Autotask default' },
      { id: 1, name: 'New' },
      { id: 5, name: 'Complete' },
    ]);
    expect(draft._card.options.priority?.map((o) => o.name)).toEqual(['Autotask default', 'High', 'Medium']);
    expect(draft._card.createTool).toBe('autotask_create_ticket');
  });

  it('reports a missing dueDateTime as an error, and not when a ticket category supplies the default', async () => {
    const { service } = fakeService();
    const { dueDateTime: _d, ...noDue } = TICKET_ARGS;
    const bad = await buildTicketDraft({ ...noDue }, deps(service));
    expect(bad.errors.join(' ')).toMatch(/dueDateTime/);
    const ok = await buildTicketDraft({ ...noDue, ticketCategory: 3 }, deps(service));
    expect(ok.errors).toEqual([]);
  });

  it('errors when the company does not exist', async () => {
    const { service } = fakeService({ getCompany: jest.fn(async () => null) });
    const draft = await buildTicketDraft({ ...TICKET_ARGS }, deps(service));
    expect(draft.errors.join(' ')).toMatch(/Company 900 was not found/);
  });
});

describe('autotask_preview_ticket through the tool handler', () => {
  function makeHandler() {
    const service = new AutotaskService(config, logger);
    jest.spyOn(service as any, 'ensureClient').mockRejectedValue(new Error('no network in tests'));
    jest.spyOn(service, 'getCompany').mockResolvedValue({ companyName: 'Acme Test Co' } as any);
    jest.spyOn(service, 'getResource').mockResolvedValue({ firstName: 'Alex', lastName: 'Example' } as any);
    jest.spyOn(service, 'getFieldInfo').mockResolvedValue([] as any);
    const rolesSpy = jest.spyOn(service, 'searchResourceRoles');
    return { service, rolesSpy, handler: new AutotaskToolHandler(service, logger) };
  }
  afterEach(() => jest.restoreAllMocks());

  it('picks the assigned resource\'s only role when none is given', async () => {
    const { handler, rolesSpy } = makeHandler();
    rolesSpy.mockResolvedValue([{ roleID: 7, roleName: 'Help Desk', resourceID: 12, isActive: true }] as any);
    const result = await handler.callTool('autotask_preview_ticket', {
      companyID: 900, title: 'T', description: 'D', assignedResourceID: 12, dueDateTime: '2026-12-10T17:00:00Z',
    });
    expect(result.isError).toBeFalsy();
    expect((result as any).structuredContent).toBeUndefined();
    const card = (result._meta as any)['itsl/card'];
    expect(card.args.assignedResourceRoleID).toBe(7);
    expect(card.rows).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Role', value: 'Help Desk' })]));
  });

  it('writes nothing: no create, update or delete call is made', async () => {
    const { service, handler } = makeHandler();
    const writeNames = Object.getOwnPropertyNames(Object.getPrototypeOf(service)).filter((n) =>
      /^(create|update|delete)/.test(n),
    );
    expect(writeNames.length).toBeGreaterThan(10);
    const spies = writeNames.map((n) => jest.spyOn(service as any, n));
    await handler.callTool('autotask_preview_ticket', {
      companyID: 900, title: 'T', description: 'D', dueDateTime: '2026-12-10T17:00:00Z',
    });
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });

  it('returns a text summary that ends by telling the model to ask before creating, and names the card', async () => {
    const { handler } = makeHandler();
    const result = await handler.callTool('autotask_preview_ticket', {
      companyID: 900, title: 'T', description: 'D', dueDateTime: '2026-12-10T17:00:00Z',
    });
    const text = result.content[0].text;
    expect(text).toContain('<autotask-data>');
    expect(text).toMatch(/ask them to confirm before calling autotask_create_ticket/);
    expect(text).toMatch(/PREVIEW ONLY - nothing has been created/);
    const def = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_preview_ticket');
    expect(def?._meta).toBe(CONFIRM_CARD_META);
  });
});

// ---------------------------------------------------------------------------

describe('autotask_preview_time_entry draft', () => {
  const TICKET_ENTRY = {
    ticketID: 5001, resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1.5, summaryNotes: 'Fixed it',
  };

  it('resolves the ticket, resource, role and work type to names', async () => {
    const { service } = fakeService();
    const draft = await buildTimeEntryDraft({ ...TICKET_ENTRY, billingCodeID: 102 }, deps(service));
    const rows = Object.fromEntries(draft._card.rows.map((r) => [r.label, r.value]));
    expect(rows).toMatchObject({
      Resource: 'Alex Example',
      Ticket: 'T20260101.0001 - Printer offline',
      Role: 'Help Desk',
      'Work type': 'Onsite Support',
    });
    expect(draft.args).toMatchObject({ ticketID: 5001, resourceID: 12, roleID: 7, billingCodeID: 102 });
  });

  it('defaults the resource to the caller', async () => {
    const { service, reads } = fakeService();
    const { resourceID: _r, ...noResource } = TICKET_ENTRY;
    const draft = await buildTimeEntryDraft(noResource, deps(service));
    expect(reads.resolveCallerResourceId).toHaveBeenCalled();
    expect(draft.args.resourceID).toBe(12);
  });

  it('errors when it cannot tell who is logging the time', async () => {
    const { service } = fakeService({ resolveCallerResourceId: jest.fn(async () => undefined) });
    const { resourceID: _r, ...noResource } = TICKET_ENTRY;
    await expect(buildTimeEntryDraft(noResource, deps(service))).rejects.toThrow(/who is logging/);
  });

  it('takes the role from the ticket when assigned to the same resource, else from the resource\'s roles', async () => {
    const own = fakeService();
    await buildTimeEntryDraft({ ...TICKET_ENTRY }, deps(own.service));
    expect(own.reads.resolveRoleForResource).not.toHaveBeenCalled();

    const other = fakeService({
      getTicket: jest.fn(async () => ({ id: 5001, ticketNumber: 'T1', title: 'x', assignedResourceID: 99, assignedResourceRoleID: 3 })),
    });
    await buildTimeEntryDraft({ ...TICKET_ENTRY }, deps(other.service));
    expect(other.reads.resolveRoleForResource).toHaveBeenCalledWith(12);
  });

  it('works out hours from start and end, and the date from the start', async () => {
    const { service } = fakeService();
    const { hoursWorked: _h, dateWorked: _d, ...rest } = TICKET_ENTRY;
    const draft = await buildTimeEntryDraft(
      { ...rest, startDateTime: '2026-12-04T09:00:00+13:00', endDateTime: '2026-12-04T10:30:00+13:00' },
      deps(service),
    );
    expect(draft.args.hoursWorked).toBe(1.5);
    expect(draft.args.dateWorked).toBe('2026-12-04');
    expect(draft.args.startDateTime).toBe('2026-12-03T20:00:00Z');
    // The date cannot be taken from a UTC start: it may be the day before.
    await expect(
      buildTimeEntryDraft({ ...rest, startDateTime: '2026-12-03T20:00:00Z', endDateTime: '2026-12-03T21:30:00Z' }, deps(service)),
    ).rejects.toThrow(/Provide dateWorked/);
    expect(hoursBetween('2026-12-04T10:00:00Z', '2026-12-04T09:00:00Z')).toBeUndefined();
  });

  it('errors when no hours can be worked out', async () => {
    const { service } = fakeService();
    const { hoursWorked: _h, ...rest } = TICKET_ENTRY;
    await expect(buildTimeEntryDraft(rest, deps(service))).rejects.toThrow(/hoursWorked/);
  });

  describe('work-type options', () => {
    it('ticket entry: active work types with Autotask default first, draft shows the default', async () => {
      const { service } = fakeService();
      const draft = await buildTimeEntryDraft({ ...TICKET_ENTRY }, deps(service));
      expect(draft._card.workTypeKey).toBe('billingCodeID');
      expect(draft._card.options.workType).toEqual([
        { id: null, name: 'Autotask default' },
        { id: 101, name: 'Remote Support' },
        { id: 102, name: 'Onsite Support' },
      ]);
      expect(draft._card.rows).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'Work type', value: 'Autotask default' })]));
      expect(draft.args).not.toHaveProperty('billingCodeID');
    });

    it('Regular Time: categories as options, billingCodeID ignored with a warning', async () => {
      const { service } = fakeService();
      const draft = await buildTimeEntryDraft(
        { resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: '', category: 'training', billingCodeID: 101 },
        deps(service),
      );
      expect(draft._card.workTypeKey).toBe('category');
      expect(draft._card.options.workType).toEqual([
        { id: 'Internal Meeting', name: 'Internal Meeting' },
        { id: 'Training', name: 'Training' },
      ]);
      expect(draft.args.category).toBe('Training');
      expect(draft.args).not.toHaveProperty('billingCodeID');
      expect(draft.warnings.join(' ')).toMatch(/billingCodeID does not apply to Regular Time/);
    });

    it('Regular Time with no category is blocked until one is chosen', async () => {
      const { service } = fakeService();
      const draft = await buildTimeEntryDraft(
        { resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: '' },
        deps(service),
      );
      expect(draft.errors.join(' ')).toMatch(/category/i);
    });
  });

  describe('previews write nothing', () => {
    it('makes no create, update or delete call', async () => {
      const { service, writes } = fakeService();
      await buildTimeEntryDraft({ ...TICKET_ENTRY }, deps(service));
      await buildTicketDraft({ ...TICKET_ARGS }, deps(service));
      expect(writes).toEqual([]);
    });
  });
});

describe('time entry warnings fire at their threshold and not below it', () => {
  const base: TimeEntryWarningInput = {
    hoursWorked: 1,
    dateWorked: '2026-12-04',
    resourceID: 12,
    ticketID: 5001,
    parentComplete: false,
    existing: [],
    now: NOW,
  };
  const warn = (over: Partial<TimeEntryWarningInput>) => timeEntryWarnings({ ...base, ...over });

  it('no warnings for an ordinary entry', () => {
    expect(warn({})).toEqual([]);
  });

  it('more than 8 hours', () => {
    expect(warn({ hoursWorked: 8 })).toEqual([]);
    expect(warn({ hoursWorked: 8.25 }).join(' ')).toMatch(/more than 8 hours/);
  });

  it('a date in the future', () => {
    expect(latestCalendarDate(NOW)).toBe('2026-12-05');
    expect(warn({ dateWorked: '2026-12-05' })).toEqual([]);
    expect(warn({ dateWorked: '2026-12-06' }).join(' ')).toMatch(/in the future/);
  });

  it('a ticket that is complete', () => {
    expect(warn({ parentComplete: true }).join(' ')).toMatch(/already complete/);
  });

  it('an overlapping entry for the same resource', () => {
    const existing = [{ id: 1, resourceID: 12, dateWorked: '2026-12-04', startDateTime: '2026-12-04T09:00:00Z', endDateTime: '2026-12-04T10:00:00Z', hoursWorked: 1, ticketID: 7 }];
    const range = (s: string, e: string) => ({ startDateTime: s, endDateTime: e });
    // Touching is not overlapping.
    expect(warn({ existing, ...range('2026-12-04T10:00:00Z', '2026-12-04T11:00:00Z') })).toEqual([]);
    expect(warn({ existing, ...range('2026-12-04T09:59:00Z', '2026-12-04T11:00:00Z') }).join(' ')).toMatch(/overlaps an existing entry/);
    // Another resource's entry is not an overlap.
    expect(warn({ existing: [{ ...existing[0], resourceID: 13 }], ...range('2026-12-04T09:30:00Z', '2026-12-04T10:30:00Z') })).toEqual([]);
  });

  it('an identical entry: same ticket, resource, date and hours', () => {
    const entry = { id: 9, resourceID: 12, dateWorked: '2026-12-04T00:00:00Z', hoursWorked: 1, ticketID: 5001 };
    expect(warn({ existing: [entry] }).join(' ')).toMatch(/identical entry already exists/);
    expect(warn({ existing: [{ ...entry, hoursWorked: 1.01 }] })).toEqual([]);
    expect(warn({ existing: [{ ...entry, ticketID: 5002 }] })).toEqual([]);
    expect(warn({ existing: [{ ...entry, dateWorked: '2026-12-03T00:00:00Z' }] })).toEqual([]);
    expect(warn({ existing: [{ ...entry, resourceID: 13 }] })).toEqual([]);
  });

  it('says so when existing entries could not be read', () => {
    expect(warn({ existing: undefined }).join(' ')).toMatch(/could not be read/);
  });

  it('the draft builder wires the complete-ticket and identical-entry warnings', async () => {
    const { service } = fakeService({
      getTicket: jest.fn(async () => ({
        id: 5001, ticketNumber: 'T1', title: 'x', status: 5, assignedResourceID: 12, assignedResourceRoleID: 7,
      })),
      searchTimeEntries: jest.fn(async () => [
        { id: 9, resourceID: 12, dateWorked: '2026-12-04T00:00:00Z', hoursWorked: 1.5, ticketID: 5001 },
      ]),
    });
    const draft = await buildTimeEntryDraft(
      { ticketID: 5001, resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1.5, summaryNotes: 'x' },
      deps(service),
    );
    expect(draft.warnings.join(' ')).toMatch(/already complete/);
    expect(draft.warnings.join(' ')).toMatch(/identical entry/);
  });
});

describe('autotask_preview_time_entry through the tool handler', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns a card draft, a confirm instruction and writes nothing', async () => {
    const service = new AutotaskService(config, logger);
    jest.spyOn(service as any, 'ensureClient').mockRejectedValue(new Error('no network in tests'));
    jest.spyOn(service, 'getTicket').mockResolvedValue({ id: 5001, ticketNumber: 'T1', title: 'x', assignedResourceID: 12, assignedResourceRoleID: 7 } as any);
    jest.spyOn(service, 'getResource').mockResolvedValue({ firstName: 'Alex', lastName: 'Example' } as any);
    jest.spyOn(service, 'searchResourceRoles').mockResolvedValue([{ roleID: 7, roleName: 'Help Desk' }] as any);
    jest.spyOn(service, 'getWorkTypeBillingCodes').mockResolvedValue([{ id: 101, name: 'Remote Support' }]);
    jest.spyOn(service, 'searchTimeEntries').mockResolvedValue([]);
    jest.spyOn(service, 'getFieldInfo').mockResolvedValue([] as any);
    const writeNames = Object.getOwnPropertyNames(Object.getPrototypeOf(service)).filter((n) => /^(create|update|delete)/.test(n));
    const spies = writeNames.map((n) => jest.spyOn(service as any, n));

    const handler = new AutotaskToolHandler(service, logger);
    const result = await handler.callTool('autotask_preview_time_entry', {
      ticketID: 5001, resourceID: 12, dateWorked: '2026-12-04', startDateTime: '2026-12-04T09:00:00Z',
      endDateTime: '2026-12-04T10:00:00Z', summaryNotes: 'Fixed it',
    });
    expect(result.isError).toBeFalsy();
    expect((result as any).structuredContent).toBeUndefined();
    const card = (result._meta as any)['itsl/card'];
    expect(card.kind).toBe('timeEntry');
    expect(card.createTool).toBe('autotask_create_time_entry');
    expect(card.args.hoursWorked).toBe(1);
    expect((result._meta as any)['itsl/record']).toEqual({ ticketID: 5001, resourceID: 12 });
    expect(result.content[0].text).toMatch(/ask them to confirm before calling autotask_create_time_entry/);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });
});

describe('autotask_create_time_entry billingCodeID', () => {
  afterEach(() => jest.restoreAllMocks());

  function makeHandler() {
    const service = new AutotaskService(config, logger);
    const createSpy = jest.spyOn(service, 'createTimeEntry').mockResolvedValue(4242);
    jest.spyOn(service, 'getTicket').mockResolvedValue({ id: 5001, assignedResourceID: 12, assignedResourceRoleID: 7 } as any);
    jest.spyOn(service, 'resolveInternalBillingCodeByName').mockResolvedValue({ id: 55, name: 'Training' });
    return { createSpy, handler: new AutotaskToolHandler(service, logger) };
  }

  it('passes billingCodeID through for a ticket entry', async () => {
    const { handler, createSpy } = makeHandler();
    const r = await handler.callTool('autotask_create_time_entry', {
      ticketID: 5001, resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: 'x', billingCodeID: 102,
    });
    expect(r.isError).toBeFalsy();
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ ticketID: 5001, billingCodeID: 102 }));
  });

  it('omits it when not given', async () => {
    const { handler, createSpy } = makeHandler();
    await handler.callTool('autotask_create_time_entry', {
      ticketID: 5001, resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: 'x',
    });
    expect(createSpy.mock.calls[0][0]).not.toHaveProperty('billingCodeID');
  });

  it('ignores it for Regular Time', async () => {
    const { handler, createSpy } = makeHandler();
    const r = await handler.callTool('autotask_create_time_entry', {
      resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: 'x', category: 'Training', billingCodeID: 102,
    });
    expect(r.isError).toBeFalsy();
    expect(createSpy.mock.calls[0][0]).not.toHaveProperty('billingCodeID');
    expect(createSpy.mock.calls[0][0]).toMatchObject({ internalBillingCodeID: 55 });
  });

  it('documents billingCodeID in the schema', () => {
    const def = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_create_time_entry');
    expect(def?.inputSchema.properties.billingCodeID.description).toContain(
      'Work type (BillingCodes id, useType 1) for a ticket/task entry. Optional: Autotask applies its default when omitted.',
    );
  });
});

// ---------------------------------------------------------------------------

describe('the card\'s confirm payload', () => {
  const timeDraft = {
    ticketID: 5001, resourceID: 12, roleID: 7, dateWorked: '2026-12-04',
    startDateTime: '2026-12-04T09:00:00Z', endDateTime: '2026-12-04T10:30:00Z', hoursWorked: 1.5, summaryNotes: 'Fixed it',
  };

  it('contains only the create tool\'s own arguments, never display-only fields', () => {
    const polluted = {
      ...timeDraft, warnings: ['x'], rows: [], _card: {}, options: {}, workTypeName: 'Remote', companyName: 'Acme',
    };
    const payload = buildTimeEntryConfirmPayload(polluted, { billingCodeID: 101, internalNotes: 'n' });
    for (const key of Object.keys(payload)) expect(TIME_ENTRY_ARG_KEYS).toContain(key);
    expect(payload).toMatchObject({ ticketID: 5001, billingCodeID: 101, internalNotes: 'n' });

    const ticket = buildTicketConfirmPayload({ companyID: 900, title: 'T', description: 'D', rows: [], _card: {} }, { title: 'T2' });
    expect(ticket).toEqual({ companyID: 900, title: 'T2', description: 'D' });
  });

  it('omits billingCodeID when Autotask default is chosen', () => {
    expect(buildTimeEntryConfirmPayload({ ...timeDraft, billingCodeID: 101 }, { billingCodeID: null })).not.toHaveProperty('billingCodeID');
    expect(buildTimeEntryConfirmPayload(timeDraft, { billingCodeID: null })).not.toHaveProperty('billingCodeID');
  });

  it('Regular Time sets category and never billingCodeID', () => {
    const regular = { resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: '' };
    const payload = buildTimeEntryConfirmPayload({ ...regular, billingCodeID: 9 }, { category: 'Training', billingCodeID: 101 });
    expect(payload.category).toBe('Training');
    expect(payload).not.toHaveProperty('billingCodeID');
  });

  it('hours and start/end are one decision: the last touched wins', () => {
    const hoursEdit = buildTimeEntryConfirmPayload(timeDraft, { hoursWorked: 2 });
    expect(hoursEdit.hoursWorked).toBe(2);
    expect(hoursEdit).not.toHaveProperty('startDateTime');
    expect(hoursEdit).not.toHaveProperty('endDateTime');

    const rangeEdit = buildTimeEntryConfirmPayload(timeDraft, { hoursWorked: 1.5, endDateTime: '2026-12-04T11:00:00Z' });
    expect(rangeEdit.hoursWorked).toBe(2);
    expect(rangeEdit.endDateTime).toBe('2026-12-04T11:00:00Z');

    // Unchanged values (the card always reports every field) change nothing.
    expect(buildTimeEntryConfirmPayload(timeDraft, { hoursWorked: 1.5, startDateTime: timeDraft.startDateTime, endDateTime: timeDraft.endDateTime })).toEqual(timeDraft);
  });

  it('keeps an empty summaryNotes, drops empty internal notes', () => {
    const payload = buildTimeEntryConfirmPayload(timeDraft, { summaryNotes: '', internalNotes: '' });
    expect(payload.summaryNotes).toBe('');
    expect(payload).not.toHaveProperty('internalNotes');
  });

  it('ticket edits: status/priority null removes the key, an emptied due date removes it', () => {
    const draft = { companyID: 900, title: 'T', description: 'D', status: 1, priority: 2, dueDateTime: '2026-12-10T17:00:00Z' };
    const payload = buildTicketConfirmPayload(draft, { status: null, priority: 1, dueDateTime: ' ' });
    expect(payload).toEqual({ companyID: 900, title: 'T', description: 'D', priority: 1 });
    expect(blockingProblems('ticket', payload).join(' ')).toMatch(/due date is required/);
    expect(blockingProblems('ticket', buildTicketConfirmPayload(draft))).toEqual([]);
  });

  it('blocks a time entry with no hours, resource or role', () => {
    expect(blockingProblems('timeEntry', { dateWorked: '2026-12-04', hoursWorked: 0, summaryNotes: '' }).length).toBeGreaterThanOrEqual(3);
    expect(blockingProblems('timeEntry', timeDraft)).toEqual([]);
  });

  it('the allowed key lists are all real arguments of the create tools', () => {
    const props = (name: string) => Object.keys(TOOL_DEFINITIONS.find((t) => t.name === name)!.inputSchema.properties);
    for (const k of TICKET_ARG_KEYS) expect(props('autotask_create_ticket')).toContain(k);
    for (const k of TIME_ENTRY_ARG_KEYS) expect(props('autotask_create_time_entry')).toContain(k);
    // The brief's list plus billingCodeID, and nothing else.
    expect([...TIME_ENTRY_ARG_KEYS].sort()).toEqual(
      ['ticketID', 'taskID', 'resourceID', 'roleID', 'roleName', 'category', 'billingCodeID', 'dateWorked', 'startDateTime', 'endDateTime', 'hoursWorked', 'summaryNotes', 'internalNotes'].sort(),
    );
  });

  it('reads the create result: id on success, error text on failure', () => {
    expect(parseCreateOutcome({ content: [{ type: 'text', text: '{"message":"ok","data":4242}' }] })).toEqual({ ok: true, id: 4242 });
    expect(parseCreateOutcome({ isError: true, content: [{ type: 'text', text: '{"error":"dueDateTime is required","tool":"x"}' }] })).toEqual({ ok: false, error: 'dueDateTime is required' });
    expect(parseCreateOutcome({ isError: true, content: [{ type: 'text', text: '{"error":"timed out","uncertain":true}' }] })).toEqual({ ok: false, uncertain: true, error: 'timed out' });
    expect(parseCreateOutcome({ content: [{ type: 'text', text: '{"message":"accepted","data":null}' }] })).toMatchObject({ ok: false, uncertain: true });
    expect(parseCreateOutcome({ content: [{ type: 'text', text: 'Please specify who is logging this time.' }] })).toMatchObject({ ok: false, uncertain: true });
    // What the server really sends: the same JSON inside the untrusted-content boundary.
    for (const tool of ['autotask_create_time_entry', 'autotask_create_ticket']) {
      const text = markUntrustedContent(tool, '{"message":"ok","data":4242}', {});
      expect(text).toContain('<autotask-data>');
      expect(parseCreateOutcome({ content: [{ type: 'text', text }] })).toEqual({ ok: true, id: 4242 });
    }
    // The id is read from content only; structuredContent is no longer consulted.
    expect(parseCreateOutcome({ content: [{ type: 'text', text: 'no id here' }], structuredContent: { data: 9 } } as any).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe('card times are the user\'s local times', () => {
  const NZ = 'Pacific/Auckland';

  it('converts a typed time to UTC on the date worked', () => {
    expect(timeRangeToUtc('2026-12-17', '09:30', '10:00', NZ)).toEqual({
      startDateTime: '2026-12-16T20:30:00Z', endDateTime: '2026-12-16T21:00:00Z',
    });
    expect(timeRangeToUtc('2026-07-17', '09:30', '10:00', NZ).startDateTime).toBe('2026-07-16T21:30:00Z'); // NZST
    expect(timeRangeToUtc('2026-12-17', '', '', NZ)).toEqual({ startDateTime: '', endDateTime: '' });
  });

  it('is right on both sides of each daylight-saving change', () => {
    const start = (date: string, time: string) => timeRangeToUtc(date, time, '', NZ).startDateTime;
    expect(start('2026-09-27', '01:30')).toBe('2026-09-26T13:30:00Z');
    expect(start('2026-09-27', '03:30')).toBe('2026-09-26T14:30:00Z');
    expect(start('2026-04-05', '01:30')).toBe('2026-04-04T12:30:00Z');
    expect(start('2026-04-05', '03:30')).toBe('2026-04-04T15:30:00Z');
  });

  it('puts an end before the start on the next day', () => {
    const r = timeRangeToUtc('2026-12-17', '23:00', '01:00', NZ);
    expect(hoursBetween(r.startDateTime, r.endDateTime)).toBe(2);
  });

  it('shows a draft time in local time and sends the same instant back', () => {
    expect(localTimeOf('2026-12-16T20:30:00Z', NZ)).toBe('09:30');
    expect(localTimeOf('2026-12-17T09:30:00+13:00', NZ)).toBe('09:30');
    expect(localTimeOf('2026-12-17T09:30:00', NZ)).toBe('09:30');
    expect(localTimeOf(undefined, NZ)).toBe('');
    expect(endTimeAfter('2026-12-17', '09:30', 0.5, NZ)).toBe('10:00');
  });

  it('refuses a bare time and converts an offset to UTC', () => {
    for (const bad of ['9:30am', '09:30', '2026-12-17', 'tomorrow']) {
      expect(() => normaliseDateTime(bad, 'startDateTime')).toThrow(/startDateTime must be a full date and time/);
    }
    expect(normaliseDateTime('2026-12-17T09:30:00+13:00', 'startDateTime')).toBe('2026-12-16T20:30:00Z');
    expect(normaliseDateTime('2026-12-16T20:30:00Z', 'startDateTime')).toBe('2026-12-16T20:30:00Z');
  });

  it('keeps Confirm off when the end is not after the start', () => {
    const same = '2026-12-16T20:30:00Z';
    expect(
      blockingProblems('timeEntry', { ticketID: 1, resourceID: 1, roleID: 1, dateWorked: '2026-12-17', hoursWorked: 1, startDateTime: same, endDateTime: same }),
    ).toEqual(['The end time must be later than the start time.']);
  });
});

describe('registration and the ui:// resource', () => {
  it('both previews are read-only, carry the confirm card meta and are categorised', () => {
    for (const name of ['autotask_preview_ticket', 'autotask_preview_time_entry']) {
      const def = TOOL_DEFINITIONS.find((t) => t.name === name);
      expect(def?.annotations?.readOnlyHint).toBe(true);
      expect(def?._meta?.['ui/resourceUri']).toBe(CONFIRM_CARD_RESOURCE_URI);
      expect(Object.values(TOOL_CATEGORIES).some((c) => c.tools.includes(name))).toBe(true);
    }
    expect(CONFIRM_CARD_RESOURCE_URI).toBe('ui://autotask/confirm-card.html');
  });

  it('the create tools point at their preview', () => {
    const desc = (n: string) => TOOL_DEFINITIONS.find((t) => t.name === n)!.description;
    expect(desc('autotask_create_ticket')).toContain('Preview with autotask_preview_ticket first; the user confirms on the card.');
    expect(desc('autotask_create_time_entry')).toContain('Preview with autotask_preview_time_entry first; the user confirms on the card.');
  });

  it('preview inputs match the create tools (time entry: hours optional)', () => {
    const get = (n: string) => TOOL_DEFINITIONS.find((t) => t.name === n)!.inputSchema;
    expect(get('autotask_preview_ticket').properties).toEqual(get('autotask_create_ticket').properties);
    expect(get('autotask_preview_time_entry').properties).toEqual(get('autotask_create_time_entry').properties);
    expect(get('autotask_preview_time_entry').required).toEqual(['summaryNotes']);
  });

  it('the resource handler lists and serves the card with the MCP Apps MIME type', async () => {
    const handler = new AutotaskResourceHandler({} as never, logger);
    const listed = (await handler.listResources()).find((r) => r.uri === CONFIRM_CARD_RESOURCE_URI);
    expect(listed?.mimeType).toBe(MCP_APP_RESOURCE_MIME);
    const content = await handler.readResource(CONFIRM_CARD_RESOURCE_URI);
    expect(content.mimeType).toBe(MCP_APP_RESOURCE_MIME);
    expect(content.text).toBe(CONFIRM_CARD_HTML);
    expect(content.text).toContain('BRAND_INJECT');
    expect(content.text).not.toContain('src="./confirm-card.ts"');
    expect(CONFIRM_CARD_HTML).not.toMatch(/WYRE/i);
  });

  it('formatPreviewText ends with the confirm instruction', () => {
    const text = formatPreviewText({
      kind: 'ticket', args: { title: 'T' }, warnings: ['w'], errors: [],
      _card: { kind: 'ticket', createTool: 'autotask_create_ticket', heading: 'Create ticket', args: { title: 'T' }, rows: [], warnings: ['w'], errors: [], options: {}, required: [] },
    });
    expect(text.split('\n').pop()).toMatch(/ask them to confirm before calling autotask_create_ticket/);
  });
});

// ---------------------------------------------------------------------------

describe('the card shows every field Confirm will send', () => {
  const covered = (kind: 'ticket' | 'timeEntry', draft: any) => {
    const payload = buildConfirmPayload(kind, draft.args);
    const rowKeys = draft._card.rows.flatMap((r: any) => r.keys);
    const others = otherFieldRows(kind, payload, rowKeys).map((o) => o.label);
    return { payload, shown: new Set<string>([...EDITABLE_KEYS[kind], ...rowKeys, ...others]), others };
  };

  it('ticket: every key the create tool accepts has an input, a row or an Other-fields entry', async () => {
    const { service } = fakeService();
    const all: Record<string, unknown> = {
      companyID: 900, title: 'T', description: 'D', status: 1, priority: 2, assignedResourceID: 12,
      assignedResourceRoleID: 7, assignedResourceRoleName: 'Help Desk', contactID: 55, queueID: 30,
      dueDateTime: '2026-12-10T17:00:00Z', ticketCategory: 3, ticketType: 4, issueType: 5, subIssueType: 6,
      source: 7, billingCodeID: 101, serviceLevelAgreementID: 8, estimatedHours: 2, projectID: 9,
      ticketAdditionalContacts: [1, 2], resolution: 'Rebooted the printer', userDefinedFields: [{ name: 'Site', value: 'North' }],
      contractID: 10, companyLocationID: 11, configurationItemID: 12,
    };
    expect([...TICKET_ARG_KEYS].sort()).toEqual(Object.keys(all).sort());
    const draft = await buildTicketDraft({ ...all }, deps(service));
    const { payload, shown } = covered('ticket', draft);
    for (const key of Object.keys(payload)) expect(shown.has(key)).toBe(true);
  });

  it('ticket: resolution and custom fields get their own rows, with the full text', async () => {
    const { service } = fakeService();
    const draft = await buildTicketDraft(
      { ...TICKET_ARGS, resolution: 'Line one\nLine two', userDefinedFields: [{ name: 'Site', value: 'North' }, { name: 'Tier', value: '2' }] },
      deps(service),
    );
    const rows = Object.fromEntries(draft._card.rows.map((r) => [r.label, r.value]));
    expect(rows.Resolution).toBe('Line one\nLine two');
    expect(rows['Custom fields']).toBe('Site = North\nTier = 2');
    expect(covered('ticket', draft).others).toEqual([]);
  });

  it('time entry: every key a Confirm may send has an input, a row or an Other-fields entry', async () => {
    const { service } = fakeService();
    const draft = await buildTimeEntryDraft(
      { ticketID: 5001, resourceID: 12, roleName: 'Help Desk', billingCodeID: 102, dateWorked: '2026-12-04', startDateTime: '2026-12-04T09:00:00Z', endDateTime: '2026-12-04T10:00:00Z', hoursWorked: 1, summaryNotes: 's', internalNotes: 'i' },
      deps(service),
    );
    const { payload, shown } = covered('timeEntry', draft);
    for (const key of Object.keys(payload)) expect(shown.has(key)).toBe(true);
    const regular = await buildTimeEntryDraft(
      { resourceID: 12, category: 'Training', dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: '' },
      deps(service),
    );
    const r = covered('timeEntry', regular);
    for (const key of Object.keys(r.payload)) expect(r.shown.has(key)).toBe(true);
    for (const key of TIME_ENTRY_ARG_KEYS) expect(shown.has(key) || r.shown.has(key) || ['taskID'].includes(key)).toBe(true);
  });

  it('a key with no dedicated row is listed read-only under Other fields', () => {
    const rows = otherFieldRows('ticket', { title: 'T', brandNewField: { a: 1 }, resolution: 'x' }, []);
    expect(rows).toEqual([
      { label: 'brandNewField', value: '{"a":1}' },
      { label: 'resolution', value: 'x' },
    ]);
    expect(otherFieldRows('ticket', { resolution: 'x' }, ['resolution'])).toEqual([]);
  });
});
