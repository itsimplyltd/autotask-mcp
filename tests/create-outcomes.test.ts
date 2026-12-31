// What a create reports when Autotask gives an ID, no ID, a refusal or no answer,
// and that the create is sent exactly once each time.

jest.mock('autotask-node', () => ({
  AutotaskClient: { create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')) },
}));

import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';
import { AutotaskService } from '../src/services/autotask.service';
import { AutotaskHttpClient } from '../src/services/autotask-http';
import { Logger } from '../src/utils/logger';
import { _resetZoneUrlCache } from '../src/utils/config';

const logger = new Logger('error');
const config = {
  name: 'test-server',
  version: '0.0.0',
  autotask: {
    username: 'user@example.com', secret: 'secret', integrationCode: 'code',
    apiUrl: 'https://webservices2.autotask.net/ATServicesRest/',
  },
};

const reply = (status: number, text: string) => ({
  ok: status < 300, status, statusText: '', headers: { get: () => null }, text: async () => text,
});

let posts: string[];
function answer(make: () => unknown): void {
  jest.spyOn(global, 'fetch' as any).mockImplementation(async (url: any, init: any) => {
    if (init?.method === 'POST' && !String(url).endsWith('/query')) posts.push(new URL(url).pathname);
    return make();
  });
}

async function call(name: string, args: Record<string, unknown>) {
  const handler = new AutotaskToolHandler(new AutotaskService(config as any, logger), logger);
  const result = await handler.callTool(name, args);
  return { isError: result.isError === true, text: result.content[0]!.text as string };
}

beforeEach(() => {
  _resetZoneUrlCache();
  posts = [];
});
afterEach(() => jest.restoreAllMocks());

const CREATES: Array<[string, Record<string, unknown>]> = [
  ['autotask_create_contract_service_adjustment', { contractID: 41, effectiveDate: '2030-01-01', unitChange: 1, contractServiceID: 7 }],
  ['autotask_create_contract_service', { contractID: 41, serviceID: 2, unitPrice: 0 }],
  ['autotask_create_contract_milestone', { contractID: 41, title: 't', amount: 1, dateDue: '2030-01-01', status: 1, isInitialPayment: false }],
  ['autotask_create_service', { name: 'n', billingCodeID: 1, periodType: 2, unitPrice: 0 }],
  ['autotask_create_ticket_note', { ticketId: 5, title: 't', description: 'd', noteType: 1, publish: 1 }],
  ['autotask_create_task_secondary_resource', { taskID: 5, resourceID: 6, roleID: 7 }],
];

describe.each(CREATES)('%s', (name, args) => {
  test('an ID in the reply is success', async () => {
    answer(() => reply(200, '{"itemId":77}'));
    const r = await call(name, args);
    expect(r).toMatchObject({ isError: false });
    expect(r.text).toMatch(/77/);
    expect(posts).toHaveLength(1);
  });

  test.each([
    ['an empty object', 200, '{}'], ['a null ID', 200, '{"itemId":null}'], ['an empty body', 200, ''],
    ['an unreadable body', 200, '<html>'], ['no content', 204, ''],
  ])('success with %s is accepted, not an error', async (_what, status, body) => {
    answer(() => reply(status, body));
    const r = await call(name, args);
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/accepted this change/);
    expect(r.text).toMatch(/no record ID/);
    expect(r.text).toMatch(/Do not send it again/);
    expect(posts).toHaveLength(1);
  });

  test.each([
    ['a refusal', 500, '{"errors":["Not allowed."]}'], ['a failure with an empty body', 500, ''],
    ['a failure with an unreadable body', 400, '<html>'], ['errors under a success status', 200, '{"errors":["Not allowed."]}'],
  ])('%s is an error', async (_what, status, body) => {
    answer(() => reply(status, body));
    const r = await call(name, args);
    expect(r.isError).toBe(true);
    expect(r.text).not.toMatch(/accepted this change/);
    if (body.includes('Not allowed')) expect(r.text).toMatch(/Not allowed/);
    expect(posts).toHaveLength(1);
  });

  test('a timeout says the change may have been saved', async () => {
    answer(() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); });
    const r = await call(name, args);
    expect(r.isError).toBe(true);
    expect(JSON.parse(r.text)).toMatchObject({ uncertain: true, error: expect.stringMatching(/may have been saved.*Read the record/) });
    expect(posts).toHaveLength(1);
  });
});

test('bulk contracts: no ID counts as created, with a note, and the rest still run', async () => {
  let n = 0;
  answer(() => reply(200, n++ === 0 ? '{}' : '{"itemId":78}'));
  const contract = { companyID: 1, contractType: 7, contractCategory: 1, startDate: '2030-01-01', endDate: '2030-01-31', status: 1 };
  const r = await call('autotask_create_contracts_bulk', {
    contracts: [{ ...contract, contractName: 'a' }, { ...contract, contractName: 'b' }],
  });
  expect(r.isError).toBe(false);
  expect(r.text).toMatch(/Created 2\/2/);
  expect(r.text).toMatch(/Do not send it again/);
  expect(posts).toHaveLength(2);
});

test('a read that gets no answer keeps the plain message', async () => {
  answer(() => { throw new Error('ECONNRESET'); });
  const client = new AutotaskHttpClient('user@example.com', 's', 'c', config.autotask.apiUrl, logger);
  await expect(client.get('Companies', 1)).rejects.toThrow(/network error: ECONNRESET$/);
});

test('the adjustment tool warns that repeating it adds the units again', () => {
  const d = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_create_contract_service_adjustment')!.description;
  expect(d).toMatch(/before and after/);
  expect(d).toMatch(/adds the units again/);
});
