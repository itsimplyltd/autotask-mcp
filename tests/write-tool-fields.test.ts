// Extra fields on the existing create/update tools: they reach the request
// body, and fields that were not given never do.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { RECORD_ARG_KEYS, TICKET_ARG_KEYS, buildConfirmPayload } from '../src/handlers/confirm-payload';
import { CONFIRM_CARD_HTML } from '../src/generated/confirm-card-html';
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

/** Field info is empty (checks are skipped); writes answer with an id. */
function mockAutotask(): jest.SpyInstance {
  return jest.spyOn(global, 'fetch' as any).mockImplementation((async (url: string) => {
    const body = url.includes('/entityInformation/')
      ? { fields: [] }
      : { itemId: 77, item: { id: 5 }, items: [] };
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
  }) as any);
}

/** Every write sent, as "<METHOD> <path>" plus parsed body. */
function writes(fetchMock: jest.SpyInstance): Array<{ route: string; body: any }> {
  return fetchMock.mock.calls
    .map((c: any[]) => ({ url: new URL(c[0]), init: c[1] as RequestInit }))
    .filter(({ url, init }) => init.method !== 'GET' && !url.pathname.endsWith('/query'))
    .map(({ url, init }) => ({
      route: `${init.method} ${url.pathname.replace('/ATServicesRest/v1.0', '')}`,
      body: JSON.parse(init.body as string),
    }));
}

const makeHandler = () => new AutotaskToolHandler(new AutotaskService(config, logger), logger);
const props = (name: string) => Object.keys(TOOL_DEFINITIONS.find((t) => t.name === name)!.inputSchema.properties);

async function call(name: string, args: Record<string, unknown>) {
  const fetchMock = mockAutotask();
  const result = await makeHandler().callTool(name, args);
  return { result, sent: writes(fetchMock) };
}

beforeEach(() => _resetZoneUrlCache());
afterEach(() => jest.restoreAllMocks());

describe('autotask_update_ticket', () => {
  const extra = {
    companyID: 11, companyLocationID: 12, queueID: 13, serviceLevelAgreementID: 14, source: 2, ticketType: 3,
    configurationItemID: 15, contractID: 16, contractServiceID: 17,
    userDefinedFields: [{ name: 'Example', value: 'x' }],
  };

  test('sends the new fields', async () => {
    const { result, sent } = await call('autotask_update_ticket', { ticketId: 5, ...extra });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([{ route: 'PATCH /Tickets', body: { id: 5, ...extra } }]);
  });

  test('sends only what was given', async () => {
    const { sent } = await call('autotask_update_ticket', { ticketId: 5, title: 't' });
    expect(sent).toEqual([{ route: 'PATCH /Tickets', body: { id: 5, title: 't' } }]);
  });
});

describe('autotask_create_ticket and its preview', () => {
  const base = { companyID: 11, title: 't', description: 'd', dueDateTime: '2030-01-01T00:00:00Z' };
  const extra = { contractID: 16, companyLocationID: 12, configurationItemID: 15 };

  test('create sends the new fields', async () => {
    const { result, sent } = await call('autotask_create_ticket', { ...base, ...extra });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([{ route: 'POST /Tickets', body: { ...base, ...extra } }]);
  });

  test('create leaves them out when not given', async () => {
    const { sent } = await call('autotask_create_ticket', base);
    expect(sent).toEqual([{ route: 'POST /Tickets', body: base }]);
  });

  test('preview accepts them, shows them and carries them to the create', async () => {
    const { result, sent } = await call('autotask_preview_ticket', { ...base, ...extra });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([]);
    const card = (result._meta as any)['itsl/card'];
    expect(card.args).toMatchObject(extra);
    expect(card.rows.flatMap((r: any) => r.keys)).toEqual(expect.arrayContaining(Object.keys(extra)));
    expect(buildConfirmPayload('ticket', card.args)).toMatchObject(extra);
    for (const key of Object.keys(extra)) expect(TICKET_ARG_KEYS).toContain(key);
    // The card bundles its own copy of the key list.
    expect(CONFIRM_CARD_HTML).toContain('configurationItemID');
  });
});

describe('autotask_update_configuration_item', () => {
  const links = {
    contractID: 1, serviceID: 2, contractServiceID: 3, serviceBundleID: 4, contractServiceBundleID: 5,
    contactID: 6, configurationItemType: 7,
  };

  test('accepts and sends the link fields', async () => {
    expect(props('autotask_update_configuration_item')).toEqual(expect.arrayContaining(Object.keys(links)));
    const { result, sent } = await call('autotask_update_configuration_item', { id: 5, ...links });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([{ route: 'PATCH /ConfigurationItems', body: { id: 5, ...links } }]);
  });

  test('null is sent, to clear a link, and nothing else is', async () => {
    const { result, sent } = await call('autotask_update_configuration_item', { id: 5, serviceID: null, serviceBundleID: 4 });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([{ route: 'PATCH /ConfigurationItems', body: { id: 5, serviceID: null, serviceBundleID: 4 } }]);
  });

  test('null is sent through autotask_execute_tool too', async () => {
    const { sent } = await call('autotask_execute_tool', {
      toolName: 'autotask_update_configuration_item',
      arguments: { id: 5, contractID: null },
    });
    expect(sent).toEqual([{ route: 'PATCH /ConfigurationItems', body: { id: 5, contractID: null } }]);
  });

  test('the description says a service and a bundle are exclusive', () => {
    const tool = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_update_configuration_item')!;
    expect(tool.description).toMatch(/serviceID.*serviceBundleID/);
    expect(tool.description).toMatch(/null/);
  });
});

describe('autotask_update_time_entry', () => {
  const extra = { contractID: 1, contractServiceID: 2, billingCodeID: 3, showOnInvoice: false, isNonBillable: true };

  test('sends the new fields', async () => {
    const { result, sent } = await call('autotask_update_time_entry', { id: 5, ...extra });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([{ route: 'PATCH /TimeEntries', body: { id: 5, ...extra } }]);
  });

  test('sends only what was given', async () => {
    const { sent } = await call('autotask_update_time_entry', { id: 5, showOnInvoice: true });
    expect(sent).toEqual([{ route: 'PATCH /TimeEntries', body: { id: 5, showOnInvoice: true } }]);
  });

  test('has no billing approval fields', () => {
    expect(props('autotask_update_time_entry').filter((k) => k.startsWith('billingApproval'))).toEqual([]);
  });
});

describe('autotask_create_task and its preview', () => {
  const base = { projectID: 21, title: 't', status: 1 };
  const extra = { assignedResourceRoleID: 1, billingCodeID: 2, departmentID: 3, isTaskBillable: false, phaseID: 4 };

  test('create sends the new fields', async () => {
    const { result, sent } = await call('autotask_create_task', { ...base, ...extra });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([{ route: 'POST /Projects/21/Tasks', body: { ...base, ...extra, taskType: 1 } }]);
  });

  test('create leaves them out when not given', async () => {
    const { sent } = await call('autotask_create_task', base);
    expect(sent).toEqual([{ route: 'POST /Projects/21/Tasks', body: { ...base, taskType: 1 } }]);
  });

  test('preview shows them and carries them to the create', async () => {
    const { result, sent } = await call('autotask_preview_task', { ...base, ...extra });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([]);
    const card = (result._meta as any)['itsl/card'];
    expect(card.args).toMatchObject(extra);
    expect(card.rows.flatMap((r: any) => r.keys)).toEqual(expect.arrayContaining(Object.keys(extra)));
    expect(buildConfirmPayload('task', card.args)).toMatchObject(extra);
    for (const key of Object.keys(extra)) expect(RECORD_ARG_KEYS.task).toContain(key);
    expect(CONFIRM_CARD_HTML).toContain('isTaskBillable');
  });

  test('the description says what an assigned resource needs', () => {
    const tool = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_create_task')!;
    expect(tool.description).toMatch(/assignedResourceRoleID.*departmentID.*billingCodeID/);
  });
});

describe('autotask_update_project', () => {
  test('sends contractID', async () => {
    const { result, sent } = await call('autotask_update_project', { projectId: 5, contractID: 9 });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([{ route: 'PATCH /Projects', body: { id: 5, contractID: 9 } }]);
  });

  test('leaves contractID out when not given', async () => {
    const { sent } = await call('autotask_update_project', { projectId: 5, status: 5 });
    expect(sent).toEqual([{ route: 'PATCH /Projects', body: { id: 5, status: 5 } }]);
  });
});
