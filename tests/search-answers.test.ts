// What a search tells its caller beyond the rows: that it found nothing, that
// there may be more, and that completed tickets were left out. Each was wrong or
// missing, and callers drew wrong conclusions from it.

jest.mock('autotask-node', () => ({
  AutotaskClient: { create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')) }
}));

import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService, MAX_PAGED_ROWS, isTicketNumber } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import { _resetZoneUrlCache } from '../src/utils/config';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');
const config: McpServerConfig = {
  name: 'test-server', version: '0.0.0',
  autotask: { username: 'user@example.com', secret: 'secret', integrationCode: 'code', apiUrl: 'https://webservices5.autotask.net/ATServicesRest/' },
} as McpServerConfig;

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, title: `row ${i + 1}` }));
const originalFetch = global.fetch;
let queries: Array<{ entity: string; body: any }>;

/** Autotask with `total` records of every kind: returns the first MaxRecords. */
function autotaskWith(total: number): AutotaskToolHandler {
  queries = [];
  global.fetch = jest.fn(async (url: any, init: any) => {
    const entity = /\/v1\.0\/([^/]+)\/query/i.exec(String(url))?.[1] ?? '';
    const body = JSON.parse(init?.body ?? '{}');
    queries.push({ entity, body });
    const items = rows(Math.min(total, body.MaxRecords ?? 500));
    const reply = { items, pageDetails: { count: items.length, nextPageUrl: null } };
    return { ok: true, status: 200, statusText: 'OK', headers: new Headers(), json: async () => reply, text: async () => JSON.stringify(reply) } as any;
  }) as any;
  return new AutotaskToolHandler(new AutotaskService(config, logger), logger);
}

const bodyOf = (r: any) => {
  const text = r.content[0].text as string;
  return JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1));
};
const nested = (h: AutotaskToolHandler, toolName: string, args: any) => h.callTool('autotask_execute_tool', { toolName, arguments: args });
const filterOf = (entity: string) => queries.find(q => q.entity === entity)!.body.filter;

beforeEach(() => _resetZoneUrlCache());
afterEach(() => { global.fetch = originalFetch; });

describe('page', () => {
  test.each([
    'autotask_search_companies', 'autotask_search_contacts', 'autotask_search_tickets', 'autotask_search_projects',
    'autotask_search_tasks', 'autotask_search_resources', 'autotask_search_time_entries', 'autotask_search_billing_items',
    'autotask_search_billing_item_approval_levels',
  ])('%s returns the page asked for', async (tool) => {
    const h = autotaskWith(25);
    const ids = async (page: number) => bodyOf(await nested(h, tool, { page, pageSize: 10 })).data.map((r: any) => r.id);
    expect(await ids(1)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(await ids(2)).toEqual([11, 12, 13, 14, 15, 16, 17, 18, 19, 20]);
    expect(await ids(3)).toEqual([21, 22, 23, 24, 25]);
  });

  test('past the end says to check page 1', async () => {
    const r = await nested(autotaskWith(5), 'autotask_search_time_entries', { page: 2, pageSize: 10 });
    expect(r.isError).toBeFalsy();
    expect(bodyOf(r)).toEqual({ message: "Nothing on page 2. Check page 1 if you haven't.", data: [] });
  });

  test('too far in is refused before anything is read', async () => {
    const r = await nested(autotaskWith(5), 'autotask_search_tickets', { page: MAX_PAGED_ROWS / 500 + 1, pageSize: 500 });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/too far in/);
    expect(queries.filter(q => q.entity === 'Tickets')).toEqual([]);
  });
});

describe('there may be more', () => {
  test('both routes say so when the page is full, and not when it is not', async () => {
    const full = autotaskWith(40);
    expect(bodyOf(await nested(full, 'autotask_search_time_entries', {})).message).toMatch(/may be more than these 25.*page:2/);
    expect(bodyOf(await full.callTool('autotask_search_time_entries', {})).summary).toMatchObject({ hasMore: true, hint: expect.stringMatching(/page:2/) });
    const short = autotaskWith(3);
    expect(bodyOf(await nested(short, 'autotask_search_time_entries', {})).message).toBe('Found 3 time entries');
    expect(bodyOf(await short.callTool('autotask_search_time_entries', {})).summary).not.toHaveProperty('hint');
  });

  test('a page cut to the tool\'s own maximum still counts as full', async () => {
    const r = await autotaskWith(400).callTool('autotask_search_projects', { pageSize: 250 });
    expect(bodyOf(r).summary).toMatchObject({ returned: 100, hasMore: true });
  });

  test('a tool with no page argument is not told to use one', async () => {
    const { message } = bodyOf(await nested(autotaskWith(40), 'autotask_search_ticket_charges', { ticketId: 7 }));
    expect(message).toMatch(/may be more/);
    expect(message).not.toMatch(/page:/);
  });
});

test.each(['autotask_search_tickets', 'autotask_search_ticket_charges'])('%s never asks Autotask for a negative number of rows', async (tool) => {
  const r = await nested(autotaskWith(0), tool, { pageSize: -5 });
  expect(queries.map(q => q.body.MaxRecords)).toEqual([1]);
  expect(bodyOf(r).message).not.toMatch(/may be more/);
});

describe('completed tickets', () => {
  const NOT_COMPLETE = { op: 'noteq', field: 'status', value: 5 };

  test('a whole ticket number finds the ticket whatever its status', async () => {
    const r = await nested(autotaskWith(1), 'autotask_search_tickets', { searchTerm: ' t20200101.0001 ' });
    expect(filterOf('Tickets')).not.toContainEqual(NOT_COMPLETE);
    expect(JSON.stringify(filterOf('Tickets'))).toContain('"t20200101.0001"');
    expect(bodyOf(r).message).not.toMatch(/Completed/);
  });

  test.each([{ searchTerm: 'T20200101' }, { searchTerm: 'printer offline' }, { queueID: 8 }])('%j leaves them out and says so', async (args) => {
    const r = await nested(autotaskWith(1), 'autotask_search_tickets', args);
    expect(filterOf('Tickets')).toContainEqual(NOT_COMPLETE);
    expect(bodyOf(r).message).toMatch(/Completed tickets are not included/);
  });

  test('a chosen status is used as given, with no note', async () => {
    const r = await nested(autotaskWith(1), 'autotask_search_tickets', { searchTerm: 'T20200101.0001', status: 5 });
    expect(filterOf('Tickets')).toContainEqual({ op: 'eq', field: 'status', value: 5 });
    expect(bodyOf(r).message).toBe('Found 1 tickets');
  });

  test('isTicketNumber wants the whole number', () => {
    expect(['T20200101.0001', 't20200101.0001', 'T20200101.12345'].every(isTicketNumber)).toBe(true);
    expect(['T20200101', 'T20200101.01', 'about T20200101.0001', '', undefined, 5].some(isTicketNumber)).toBe(false);
  });
});

describe('nothing found', () => {
  test('is an answer on both routes, not an error', async () => {
    const h = autotaskWith(0);
    for (const r of [await h.callTool('autotask_search_tickets', { queueID: 8 }), await nested(h, 'autotask_search_tickets', { queueID: 8 })]) {
      expect(r.isError).toBeFalsy();
      expect(bodyOf(r).data).toEqual([]);
      expect(bodyOf(r).message).toMatch(/No tickets found.*queueID=8.*zero results\. Do not guess.*may not be allowed to see them.*Completed tickets are not included/);
    }
  });

  test('a search that fails is still an error', async () => {
    const h = autotaskWith(0);
    global.fetch = jest.fn(async () => { throw new Error('network down'); }) as any;
    expect((await nested(h, 'autotask_search_time_entries', { ticketId: 1 })).isError).toBe(true);
  });
});

describe('autotask_search_resources', () => {
  test('uses isActive and resourceType', async () => {
    await nested(autotaskWith(1), 'autotask_search_resources', { isActive: false, resourceType: 'Contractor' });
    expect(filterOf('Resources')).toEqual([
      { op: 'eq', field: 'isActive', value: false }, { op: 'eq', field: 'resourceType', value: 'Contractor' },
    ]);
  });

  test.each([['false', false], ['true', true], [0, false], [1, true]])('reads isActive %j as %j', async (sent, want) => {
    await nested(autotaskWith(1), 'autotask_search_resources', { isActive: sent });
    expect(filterOf('Resources')).toEqual([{ op: 'eq', field: 'isActive', value: want }]);
  });

  test('refuses an isActive that is neither', async () => {
    const r = await nested(autotaskWith(1), 'autotask_search_resources', { isActive: 'yes please' });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/must be true or false/);
  });

  test('still takes the numbers it used to describe, and refuses anything else', async () => {
    await nested(autotaskWith(1), 'autotask_search_resources', { resourceType: 1 });
    expect(filterOf('Resources')).toEqual([{ op: 'eq', field: 'resourceType', value: 'Employee' }]);
    const r = await nested(autotaskWith(1), 'autotask_search_resources', { resourceType: 3 });
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toMatch(/Employee or Contractor/);
  });
});
