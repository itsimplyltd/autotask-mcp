// A partial update must never be retried as PUT: PUT clears every field it does not carry.

import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';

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

afterEach(() => jest.restoreAllMocks());

const cases: Array<[string, (s: AutotaskService) => Promise<unknown>]> = [
  ['ticket', (s) => s.updateTicket(5, { title: 't' } as any)],
  ['project', (s) => s.updateProject(5, { projectName: 'p' } as any)],
  ['contract', (s) => s.updateContract(5, { contractName: 'c' } as any)],
];

test.each(cases)('a 404 on a %s update fails and sends no PUT', async (_name, run) => {
  const methods: string[] = [];
  jest.spyOn(global, 'fetch' as any).mockImplementation((async (_url: string, init: RequestInit) => {
    methods.push(init.method as string);
    const missing = init.method === 'PATCH';
    return {
      ok: !missing,
      status: missing ? 404 : 200,
      headers: { get: () => null },
      text: async () => JSON.stringify(missing ? { errors: ['not found'] } : { fields: [], items: [], item: { id: 5 } }),
    };
  }) as any);
  await expect(run(new AutotaskService(config, new Logger('error')))).rejects.toThrow();
  expect(methods).toContain('PATCH');
  expect(methods).not.toContain('PUT');
});
