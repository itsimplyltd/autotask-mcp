// autotask_create_configuration_item and autotask_update_configuration_item.
// Fictional ids and values only.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')),
  },
}));

import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import { _resetZoneUrlCache } from '../src/utils/config';
import type { FieldInfo } from '../src/services/picklist.cache';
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

const f = (over: Partial<FieldInfo> & { name: string }): FieldInfo => ({
  dataType: 'string', isRequired: false, isReadOnly: false, isQueryable: true, isReference: false, isPickList: false, ...over,
});
const CI_FIELDS: FieldInfo[] = [
  f({ name: 'companyID', isRequired: true }),
  f({ name: 'productID', isRequired: true }),
  f({ name: 'referenceTitle', isRequired: true }),
  f({ name: 'configurationItemType', isRequired: true, isPickList: true, picklistValues: [{ value: '4', label: 'Firewall', isActive: true }] }),
  f({ name: 'serialNumber' }), f({ name: 'isActive' }),
];

const ARGS = { companyID: 900, productID: 4400, referenceTitle: 'Office Firewall', configurationItemType: 4, serialNumber: 'SN-0001' };

function bodyOf(result: { content: Array<{ text?: string }> }): any {
  const text = result.content[0]!.text ?? '';
  const inner = /^<autotask-data>\n([\s\S]*?)\n<\/autotask-data>/.exec(text)?.[1] ?? text;
  return JSON.parse(inner);
}

describe('autotask_create_configuration_item', () => {
  function makeHandler(existing: any[] = []) {
    const service = new AutotaskService(config, logger);
    jest.spyOn(service as any, 'ensureClient').mockRejectedValue(new Error('no network in tests'));
    jest.spyOn(service, 'getFieldInfo').mockResolvedValue(CI_FIELDS);
    const search = jest.spyOn(service, 'searchConfigurationItems').mockResolvedValue(existing as any);
    const create = jest.spyOn(service, 'createConfigurationItem').mockResolvedValue(9001);
    return { handler: new AutotaskToolHandler(service, logger), search, create };
  }
  afterEach(() => jest.restoreAllMocks());

  it('creates, defaults isActive to true, and returns the new id and a message', async () => {
    const { handler, create, search } = makeHandler();
    const result = await handler.callTool('autotask_create_configuration_item', { ...ARGS });
    expect(result.isError).toBeFalsy();
    expect(bodyOf(result)).toEqual({ message: 'Successfully created configuration item with ID: 9001', data: 9001 });
    expect(create).toHaveBeenCalledWith({ ...ARGS, isActive: true });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ companyID: 900, serialNumber: 'SN-0001', isActive: true }));
  });

  it('refuses a serial number already on an active item for the company', async () => {
    const { handler, create } = makeHandler([{ id: 8001, serialNumber: 'sn-0001' }]);
    const result = await handler.callTool('autotask_create_configuration_item', { ...ARGS });
    expect(result.isError).toBe(true);
    expect(bodyOf(result).error).toMatch(/already on an active configuration item.*8001.*allowDuplicateSerial: true/);
    expect(create).not.toHaveBeenCalled();
  });

  it('creates anyway with allowDuplicateSerial, and does not send that flag to Autotask', async () => {
    const { handler, create, search } = makeHandler([{ id: 8001, serialNumber: 'SN-0001' }]);
    const result = await handler.callTool('autotask_create_configuration_item', { ...ARGS, allowDuplicateSerial: true });
    expect(result.isError).toBeFalsy();
    expect(search).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]![0]).not.toHaveProperty('allowDuplicateSerial');
  });

  it('a missing productID says to search products by model code', async () => {
    const { handler, create } = makeHandler();
    const { productID: _p, ...noProduct } = ARGS;
    const result = await handler.callTool('autotask_create_configuration_item', noProduct);
    expect(result.isError).toBe(true);
    expect(bodyOf(result).error).toMatch(/no default product.*manufacturerProductName/);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses an invalid picklist value before the POST, naming the field', async () => {
    const { handler, create } = makeHandler();
    const result = await handler.callTool('autotask_create_configuration_item', { ...ARGS, configurationItemType: 99 });
    expect(result.isError).toBe(true);
    expect(bodyOf(result).error).toMatch(/configurationItemType/);
    expect(create).not.toHaveBeenCalled();
  });

  it('still creates when the field metadata is unavailable (Autotask validates)', async () => {
    const { handler, create } = makeHandler();
    jest.spyOn(handler['autotaskService'], 'getFieldInfo').mockRejectedValue(new Error('down'));
    const result = await handler.callTool('autotask_create_configuration_item', { ...ARGS });
    expect(result.isError).toBeFalsy();
    expect(create).toHaveBeenCalled();
  });
});

describe('autotask_update_configuration_item', () => {
  beforeEach(() => _resetZoneUrlCache());
  afterEach(() => jest.restoreAllMocks());

  const CURRENT = { id: 5555, referenceTitle: 'Old Title', serialNumber: 'SN-0001', isActive: true, notes: 'keep me' };

  /** GET returns `current` (then `after`); PATCH answers `patchStatus`; anything else is a 200. */
  function mockFetch(opts: { patchStatus?: number; after?: Record<string, unknown> } = {}) {
    let gets = 0;
    return jest.spyOn(global, 'fetch' as any).mockImplementation((...args: any[]) => {
      const init = args[1] as RequestInit;
      if (init.method === 'GET') {
        gets += 1;
        const item = gets === 1 ? CURRENT : { ...CURRENT, ...(opts.after ?? {}) };
        return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ item }) } as any);
      }
      if (init.method === 'PATCH' && opts.patchStatus && opts.patchStatus !== 200) {
        return Promise.resolve({
          ok: false, status: opts.patchStatus, headers: { get: () => null },
          text: async () => '<html><title>404 - File or directory not found.</title></html>',
        } as any);
      }
      return Promise.resolve({ ok: true, status: 200, headers: { get: () => null }, text: async () => '' } as any);
    });
  }
  const routes = (m: jest.SpyInstance) =>
    m.mock.calls.map((c: any[]) => `${(c[1] as RequestInit).method} ${new URL(c[0] as string).pathname.replace('/ATServicesRest/v1.0', '')}`);

  it('PATCHes only the named fields (plus id) and returns before and after', async () => {
    const fetchMock = mockFetch({ after: { referenceTitle: 'New Title' } });
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
    const result = await handler.callTool('autotask_update_configuration_item', { id: 5555, referenceTitle: 'New Title' });
    expect(result.isError).toBeFalsy();
    expect(routes(fetchMock)).toEqual(['GET /ConfigurationItems/5555', 'PATCH /ConfigurationItems', 'GET /ConfigurationItems/5555']);
    const patch = fetchMock.mock.calls.find((c: any[]) => (c[1] as RequestInit).method === 'PATCH')!;
    expect(JSON.parse((patch[1] as RequestInit).body as string)).toEqual({ referenceTitle: 'New Title', id: 5555 });
    expect(bodyOf(result).data).toEqual({
      id: 5555,
      changes: { referenceTitle: { before: 'Old Title', after: 'New Title' } },
    });
  });

  it('refuses a field outside the allow-list, and an update with no fields', async () => {
    const fetchMock = mockFetch();
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
    const refused = await handler.callTool('autotask_update_configuration_item', { id: 5555, companyID: 1 });
    expect(refused.isError).toBe(true);
    const empty = await handler.callTool('autotask_update_configuration_item', { id: 5555 });
    expect(empty.isError).toBe(true);
    expect(bodyOf(empty).error).toMatch(/at least one/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses the allow-list check in the handler too (nested execute_tool path)', async () => {
    mockFetch();
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
    const dispatch = (handler as any).getDispatchTable().get('autotask_update_configuration_item');
    await expect(dispatch({ id: 5555, contractID: 3 })).rejects.toThrow(/Cannot update contractID/);
  });

  it('a 404 on PATCH is an error and is never retried as a PUT (a PUT would NULL every unsent field)', async () => {
    const fetchMock = mockFetch({ patchStatus: 404 });
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
    const result = await handler.callTool('autotask_update_configuration_item', { id: 5555, notes: 'x' });
    expect(result.isError).toBe(true);
    const sent = routes(fetchMock);
    expect(sent).toEqual(['GET /ConfigurationItems/5555', 'PATCH /ConfigurationItems']);
    expect(sent.some((r) => r.startsWith('PUT'))).toBe(false);
  });

  it('reports a configuration item that does not exist, without writing', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue({
      ok: false, status: 404, headers: { get: () => null }, text: async () => 'HTTP 404',
    } as any);
    const handler = new AutotaskToolHandler(new AutotaskService(config, logger), logger);
    const result = await handler.callTool('autotask_update_configuration_item', { id: 5555, notes: 'x' });
    expect(result.isError).toBe(true);
    expect(routes(fetchMock).every((r) => r.startsWith('GET'))).toBe(true);
  });
});
