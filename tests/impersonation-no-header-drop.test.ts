// A call sent with a configured impersonation resource ID that Autotask refuses
// fails, and is never sent again without the ImpersonationResourceId header.
//
// (Impersonation derived from the acting user's email is a separate,
// best-effort path; see impersonation-acting-user-email.test.ts.)

import { AutotaskHttpClient, _resetRateLimitCooldowns, _resetTenantSemaphores } from '../src/services/autotask-http';
import { _resetZoneUrlCache } from '../src/utils/config';

const logger = { info: jest.fn(), error: jest.fn(), debug: jest.fn(), warn: jest.fn() };

const makeClient = () =>
  new AutotaskHttpClient(
    'user@example.com', 'secret', 'integration-code',
    'https://webservices2.autotask.net/ATServicesRest/', logger as any, 42,
  );

function refuse(status: number, message: string): jest.SpyInstance {
  return jest.spyOn(global, 'fetch' as any).mockResolvedValue({
    ok: false,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify({ errors: [message] }),
  } as unknown as Response);
}

const CALLS: Array<[string, (c: AutotaskHttpClient) => Promise<unknown>]> = [
  ['create', (c) => c.create('Tickets', { title: 't' })],
  ['child create', (c) => c.childCreate('Tickets', 7, 'Notes', { title: 't' })],
  ['update', (c) => c.update('Services', 7, { name: 'n' }, { putFallback: false })],
  ['child update', (c) => c.childUpdate('Tickets', 7, 'Notes', 9, { title: 't' })],
  ['child delete', (c) => c.childDelete('Tickets', 7, 'Attachments', 9)],
  ['get', (c) => c.get('Tickets', 7)],
  ['query', (c) => c.query('Tickets', [{ op: 'eq', field: 'id', value: 7 }])],
];

const REFUSALS: Array<[number, string]> = [
  [401, 'The user is not authorized to impersonate'],
  [401, 'Invalid user'],
  [403, 'Permission denied'],
  [500, 'The logged in Resource does not have the adequate permissions to create this entity type.'],
  [500, 'Impersonation is not allowed for this resource'],
];

beforeEach(() => {
  _resetZoneUrlCache();
  _resetRateLimitCooldowns();
  _resetTenantSemaphores();
});
afterEach(() => jest.restoreAllMocks());

describe.each(REFUSALS)('HTTP %i "%s" with a configured impersonation ID', (status, message) => {
  test.each(CALLS)('%s fails and every attempt carries the header', async (_name, run) => {
    const fetchMock = refuse(status, message);
    await expect(run(makeClient())).rejects.toThrow(`HTTP ${status}`);
    // A 401 is retried once against a freshly resolved zone; that keeps the header.
    expect(fetchMock).toHaveBeenCalledTimes(status === 401 ? 2 : 1);
    for (const [, init] of fetchMock.mock.calls as any[]) {
      expect(init.headers.ImpersonationResourceId).toBe('42');
    }
  });
});
