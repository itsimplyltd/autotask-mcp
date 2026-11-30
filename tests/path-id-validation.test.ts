// Ids that go into a request path must be integers (or strings of digits).
// Anything else is refused before a request is sent.

import {
  AutotaskHttpClient,
  _resetRateLimitCooldowns,
  _resetTenantSemaphores,
} from '../src/services/autotask-http';
import { _resetZoneUrlCache } from '../src/utils/config';

const logger = { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() };
const realFetch = global.fetch;

const makeClient = () =>
  new AutotaskHttpClient(
    'user@example.com',
    'secret',
    'integration-code',
    'https://webservices28.autotask.net/ATServicesRest/',
    logger as any
  );

const urls: string[] = [];

beforeEach(() => {
  urls.length = 0;
  _resetRateLimitCooldowns();
  _resetTenantSemaphores();
  _resetZoneUrlCache();
  global.fetch = jest.fn(async (url: any) => {
    urls.push(String(url));
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ itemId: 1, item: { id: 1 }, items: [] }),
      text: async () => JSON.stringify({ itemId: 1, item: { id: 1 }, items: [] }),
    } as unknown as Response;
  }) as any;
});

afterAll(() => {
  global.fetch = realFetch;
});

const BAD = ['../Tasks/5', '5/../../Tasks/5', '5?x=1', '5#', ' 5', '', 'abc', -1, 1.5, NaN, null, undefined, [5], { id: 5 }];

describe('ids in request paths', () => {
  test('childCreate refuses a non-integer parent id and sends nothing', async () => {
    const http = makeClient();
    for (const id of BAD) {
      await expect(http.childCreate('Tickets', id as any, 'Notes', { description: 'd' })).rejects.toThrow(/No request was sent/);
    }
    expect(urls).toEqual([]);
  });

  test('childGet, childQuery and childDelete refuse bad parent or child ids', async () => {
    const http = makeClient();
    for (const id of BAD) {
      await expect(http.childGet('Tickets', id as any, 'Notes', 1)).rejects.toThrow(/No request was sent/);
      await expect(http.childGet('Tickets', 1, 'Notes', id as any)).rejects.toThrow(/No request was sent/);
      await expect(http.childQuery('Tickets', id as any, 'Notes', [])).rejects.toThrow(/No request was sent/);
      await expect(http.childDelete('Tickets', id as any, 'ChecklistItems', 1)).rejects.toThrow(/No request was sent/);
      await expect(http.childDelete('Tickets', 1, 'ChecklistItems', id as any)).rejects.toThrow(/No request was sent/);
      await expect(http.get('Tickets', id as any)).rejects.toThrow(/No request was sent/);
    }
    expect(urls).toEqual([]);
  });

  test('integers and digit strings still work, and parent 0 is allowed', async () => {
    const http = makeClient();
    await http.childCreate('Tickets', 12345, 'Notes', { description: 'd' });
    await http.childCreate('Tickets', '12345' as any, 'Notes', { description: 'd' });
    await http.childCreate('Companies', 0, 'Notes', { description: 'd' });
    await http.childGet('Tickets', '7' as any, 'Notes', '9' as any);
    await http.childQuery('Projects', 3, 'Notes', []);
    await http.childDelete('Tickets', 4, 'ChecklistItems', 5);
    await http.get('Companies', 0);
    const paths = urls.map((u) => new URL(u).pathname.replace(/^.*\/v1\.0/i, ''));
    expect(paths).toEqual([
      '/Tickets/12345/Notes',
      '/Tickets/12345/Notes',
      '/Companies/0/Notes',
      '/Tickets/7/Notes/9',
      '/Projects/3/Notes/query',
      '/Tickets/4/ChecklistItems/5',
      '/Companies/0',
    ]);
  });

  test('child id 0 is refused', async () => {
    const http = makeClient();
    await expect(http.childGet('Tickets', 1, 'Notes', 0)).rejects.toThrow(/positive integer/);
    await expect(http.childDelete('Tickets', 1, 'ChecklistItems', 0)).rejects.toThrow(/positive integer/);
    expect(urls).toEqual([]);
  });
});
