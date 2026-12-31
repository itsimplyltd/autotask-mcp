// New write tools and the contract-service write routes: exact method, path and
// body, plus missing arguments and bad path ids.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { NO_FREE_TEXT_TOOLS } from '../src/utils/untrusted-content';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';
import { _resetZoneUrlCache } from '../src/utils/config';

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

function mockFetchOk(body: unknown = { itemId: 77 }): jest.SpyInstance {
  return jest.spyOn(global, 'fetch' as any).mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response);
}

function sent(fetchMock: jest.SpyInstance): Array<{ route: string; body?: any }> {
  return fetchMock.mock.calls.map((c: any[]) => {
    const init = c[1] as RequestInit;
    return {
      route: `${init.method} ${new URL(c[0]).pathname.replace('/ATServicesRest/v1.0', '')}`,
      ...(init.body !== undefined && { body: JSON.parse(init.body as string) }),
    };
  });
}

async function call(name: string, args: Record<string, unknown>, reply?: unknown) {
  const fetchMock = mockFetchOk(reply);
  const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
  const result = await handler.callTool(name, args);
  return { result, requests: sent(fetchMock), text: result.content[0]!.text };
}

beforeEach(() => _resetZoneUrlCache());
afterEach(() => jest.restoreAllMocks());

interface Case {
  tool: string;
  category: string;
  args: Record<string, unknown>;
  request: { route: string; body?: unknown };
  required: string[];
  /** Arguments that go into the request path. */
  pathIds: string[];
  destructive?: boolean;
  /** For a tool that reads before and after it writes: what every request is answered with, and the read. */
  reply?: unknown;
  read?: { route: string; body?: unknown };
}

const CASES: Case[] = [
  {
    tool: 'autotask_update_task', category: 'projects',
    args: {
      projectID: 21, id: 8, title: 't', description: 'd', status: 5, assignedResourceID: 1, assignedResourceRoleID: 2,
      departmentID: 3, billingCodeID: 4, isTaskBillable: false, phaseID: 6, estimatedHours: 1.5,
      startDateTime: '2030-01-01T00:00:00Z', endDateTime: '2030-01-02T00:00:00Z',
    },
    request: {
      route: 'PATCH /Projects/21/Tasks',
      body: {
        id: 8, projectID: 21, title: 't', description: 'd', status: 5, assignedResourceID: 1, assignedResourceRoleID: 2,
        departmentID: 3, billingCodeID: 4, isTaskBillable: false, phaseID: 6, estimatedHours: 1.5,
        startDateTime: '2030-01-01T00:00:00Z', endDateTime: '2030-01-02T00:00:00Z',
      },
    },
    required: ['projectID', 'id'], pathIds: ['projectID'],
  },
  {
    tool: 'autotask_update_ticket_note', category: 'tickets',
    args: { ticketId: 31, noteId: 9, title: 't', description: 'd', noteType: 1, publish: 2 },
    request: { route: 'PATCH /Tickets/31/Notes', body: { id: 9, title: 't', description: 'd', noteType: 1, publish: 2 } },
    required: ['ticketId', 'noteId'], pathIds: ['ticketId'],
  },
  {
    tool: 'autotask_create_contract_service', category: 'financial',
    args: { contractID: 41, serviceID: 2, unitPrice: 10 },
    request: { route: 'POST /Contracts/41/Services', body: { contractID: 41, serviceID: 2, unitPrice: 10 } },
    required: ['contractID', 'serviceID', 'unitPrice'], pathIds: ['contractID'],
  },
  {
    tool: 'autotask_update_contract_service', category: 'financial',
    args: { id: 7, contractID: 41, unitPrice: 12 },
    request: { route: 'PATCH /Contracts/41/Services', body: { id: 7, contractID: 41, unitPrice: 12 } },
    required: ['id', 'contractID'], pathIds: ['contractID'],
  },
  {
    tool: 'autotask_create_contract_milestone', category: 'financial',
    args: { contractID: 41, title: 't', amount: 10, dateDue: '2030-01-01', status: 1, isInitialPayment: false },
    request: {
      route: 'POST /Contracts/41/Milestones',
      body: { contractID: 41, title: 't', amount: 10, dateDue: '2030-01-01', status: 1, isInitialPayment: false },
    },
    required: ['contractID', 'title', 'amount', 'dateDue', 'status', 'isInitialPayment'], pathIds: ['contractID'],
  },
  {
    tool: 'autotask_update_contract_milestone', category: 'financial',
    args: { id: 7, contractID: 41, amount: 12 },
    request: { route: 'PATCH /Contracts/41/Milestones', body: { id: 7, contractID: 41, amount: 12 } },
    required: ['id', 'contractID'], pathIds: ['contractID'],
    reply: { items: [{ id: 7, contractID: 41, amount: 10, status: 1 }] },
    read: { route: 'POST /ContractMilestones/query', body: { filter: [{ op: 'eq', field: 'id', value: 7 }], MaxRecords: 1 } },
  },
  {
    tool: 'autotask_create_contract_service_adjustment', category: 'financial',
    args: { contractID: 41, effectiveDate: '2030-01-01', unitChange: -2, contractServiceID: 7, adjustedUnitPrice: 11, adjustedUnitCost: 3 },
    request: {
      route: 'POST /ContractServiceAdjustments',
      body: { contractID: 41, effectiveDate: '2030-01-01', unitChange: -2, contractServiceID: 7, adjustedUnitPrice: 11, adjustedUnitCost: 3 },
    },
    required: ['contractID', 'effectiveDate', 'unitChange'], pathIds: [],
  },
  {
    tool: 'autotask_create_service', category: 'products_and_services',
    args: {
      name: 'n', description: 'd', sku: 's', billingCodeID: 1, periodType: 2, unitPrice: 10, unitCost: 4,
      markupRate: 1.5, invoiceDescription: 'i', isActive: true,
    },
    request: {
      route: 'POST /Services',
      body: {
        name: 'n', description: 'd', sku: 's', billingCodeID: 1, periodType: 2, unitPrice: 10, unitCost: 4,
        markupRate: 1.5, invoiceDescription: 'i', isActive: true,
      },
    },
    required: ['name', 'billingCodeID', 'periodType', 'unitPrice'], pathIds: [],
  },
  {
    tool: 'autotask_update_service', category: 'products_and_services',
    args: { id: 51, unitPrice: 12, isActive: false },
    request: { route: 'PATCH /Services', body: { id: 51, unitPrice: 12, isActive: false } },
    required: ['id'], pathIds: [],
  },
  {
    tool: 'autotask_create_ticket_secondary_resource', category: 'tickets',
    args: { ticketID: 31, resourceID: 1, roleID: 2 },
    request: { route: 'POST /Tickets/31/SecondaryResources', body: { ticketID: 31, resourceID: 1, roleID: 2 } },
    required: ['ticketID', 'resourceID', 'roleID'], pathIds: ['ticketID'],
  },
  {
    tool: 'autotask_create_task_secondary_resource', category: 'projects',
    args: { taskID: 61, resourceID: 1, roleID: 2 },
    request: { route: 'POST /Tasks/61/SecondaryResources', body: { taskID: 61, resourceID: 1, roleID: 2 } },
    required: ['taskID', 'resourceID', 'roleID'], pathIds: ['taskID'],
  },
  {
    tool: 'autotask_delete_ticket_attachment', category: 'tickets', destructive: true,
    args: { ticketId: 31, attachmentId: 3 },
    request: { route: 'DELETE /Tickets/31/Attachments/3' },
    required: ['ticketId', 'attachmentId'], pathIds: ['ticketId', 'attachmentId'],
  },
];

describe.each(CASES)('$tool', (c) => {
  const def = () => TOOL_DEFINITIONS.find((t) => t.name === c.tool)!;

  test('sends exactly this request', async () => {
    const { result, requests } = await call(c.tool, c.args, c.reply);
    expect(result.isError).toBeFalsy();
    expect(requests).toEqual(c.read ? [c.read, c.request, c.read] : [c.request]);
  });

  test('is listed in its category with the required arguments', () => {
    expect(def().inputSchema.required).toEqual(c.required);
    expect(TOOL_CATEGORIES[c.category]!.tools).toContain(c.tool);
  });

  test.each(c.required)('refuses a call without %s, sending nothing', async (key) => {
    const { [key]: _omitted, ...args } = c.args;
    const { result, requests, text } = await call(c.tool, args);
    expect(result.isError).toBe(true);
    expect(text).toContain(key);
    expect(requests).toEqual([]);
  });

  test('refuses an unknown argument', async () => {
    const { result, requests } = await call(c.tool, { ...c.args, nonsense: 1 });
    expect(result.isError).toBe(true);
    expect(requests).toEqual([]);
  });

  const bad = c.pathIds.flatMap((key) => [-1, 1.5, '1/../../Companies'].map((value) => [key, value] as const));
  if (bad.length > 0) {
    test.each(bad)('refuses %s = %p, sending nothing', async (key, value) => {
      const { result, requests } = await call(c.tool, { ...c.args, [key]: value });
      expect(result.isError).toBe(true);
      expect(requests).toEqual([]);
    });
  }
});

describe('update tools send only what was given', () => {
  test.each([
    ['autotask_update_task', { projectID: 21, id: 8, status: 5 }, 'PATCH /Projects/21/Tasks', { id: 8, projectID: 21, status: 5 }],
    ['autotask_update_ticket_note', { ticketId: 31, noteId: 9, publish: 1 }, 'PATCH /Tickets/31/Notes', { id: 9, publish: 1 }],
    ['autotask_update_service', { id: 51, name: 'n' }, 'PATCH /Services', { id: 51, name: 'n' }],
  ] as const)('%s', async (tool, args, route, body) => {
    const { requests } = await call(tool, args);
    expect(requests).toEqual([{ route, body }]);
  });

  test.each([
    ['autotask_update_task', { projectID: 21, id: 8 }],
    ['autotask_update_ticket_note', { ticketId: 31, noteId: 9 }],
    ['autotask_update_service', { id: 51 }],
  ] as const)('%s with nothing to change sends nothing', async (tool, args) => {
    const { result, requests, text } = await call(tool, args);
    expect(result.isError).toBe(true);
    expect(text).toMatch(/No fields to update/);
    expect(requests).toEqual([]);
  });

  test('autotask_update_service never falls back to a PUT', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: false, status: 404, headers: { get: () => null }, text: async () => 'not found',
    } as unknown as Response);
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
    const result = await handler.callTool('autotask_update_service', { id: 51, name: 'n' });
    expect(result.isError).toBe(true);
    expect(sent(fetchMock).map((r) => r.route)).toEqual(['PATCH /Services']);
  });
});

describe('autotask_create_contract_service_adjustment', () => {
  const base = { contractID: 41, effectiveDate: '2030-01-01', unitChange: 1 };

  test('accepts serviceID instead of contractServiceID', async () => {
    const { requests } = await call('autotask_create_contract_service_adjustment', { ...base, serviceID: 2 });
    expect(requests).toEqual([{ route: 'POST /ContractServiceAdjustments', body: { ...base, serviceID: 2 } }]);
  });

  test.each([
    ['neither', {}],
    ['both', { serviceID: 2, contractServiceID: 7 }],
  ])('refuses %s of contractServiceID and serviceID', async (_name, extra) => {
    const { result, requests, text } = await call('autotask_create_contract_service_adjustment', { ...base, ...extra });
    expect(result.isError).toBe(true);
    expect(text).toMatch(/exactly one of contractServiceID or serviceID/);
    expect(requests).toEqual([]);
  });

  test('says unitChange is a change in quantity, not the new total', () => {
    const tool = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_create_contract_service_adjustment')!;
    expect(tool.inputSchema.properties.unitChange.description).toMatch(/not the new total/);
  });
});

describe('annotations', () => {
  test('the attachment delete is marked destructive and irreversible', () => {
    const tool = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_delete_ticket_attachment')!;
    expect(tool.annotations?.destructiveHint).toBe(true);
    expect(tool.annotations?.readOnlyHint).toBe(false);
    expect(tool.annotations?.title).toMatch(/\(irreversible\)/);
    expect(NO_FREE_TEXT_TOOLS.has(tool.name)).toBe(true);
  });

  test.each(CASES.filter((c) => !c.destructive && !c.tool.endsWith('contract_service')).map((c) => c.tool))(
    '%s is a non-destructive write',
    (name) => {
      const tool = TOOL_DEFINITIONS.find((t) => t.name === name)!;
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
    },
  );
});

describe('router', () => {
  test.each([
    ['edit the note on ticket 31', 'autotask_update_ticket_note'],
    ['add a note to ticket 31', 'autotask_create_ticket_note'],
    ['update ticket 31', 'autotask_update_ticket'],
    ['delete the attachment on ticket 31', 'autotask_delete_ticket_attachment'],
    ['create a new service', 'autotask_create_service'],
    ['update the service price', 'autotask_update_service'],
    ['search the service catalog', 'autotask_search_services'],
  ])('"%s" -> %s', async (intent, tool) => {
    const { text } = await call('autotask_router', { intent });
    expect(text).toContain(`"suggestedTool":"${tool}"`);
  });
});
