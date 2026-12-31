// Contract milestone create and update: what is sent, what is refused before a
// write, and what the caller is told afterwards.

jest.mock('autotask-node', () => ({
  AutotaskClient: { create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')) },
}));

import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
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

const CREATE = 'autotask_create_contract_milestone';
const UPDATE = 'autotask_update_contract_milestone';

const HELD = {
  id: 7, contractID: 41, title: 'Stage one', description: 'd', amount: 100, status: 1,
  dateDue: '2030-01-31T00:00:00', billingCodeID: 4,
};

const READ = {
  route: 'POST /ContractMilestones/query',
  body: { filter: [{ op: 'eq', field: 'id', value: 7 }], MaxRecords: 1 },
};
const patch = (body: Record<string, unknown>) => ({ route: 'PATCH /Contracts/41/Milestones', body: { id: 7, contractID: 41, ...body } });

type Reply = { status?: number; body?: unknown };
const found = (record: Record<string, unknown> = {}): Reply => ({ body: { items: [{ ...HELD, ...record }] } });
const OK: Reply = { body: { itemId: 7 } };

let fetchMock: jest.SpyInstance;

/** Answer each request in turn. A request with no answer left fails the test through `sent()`. */
function answer(...replies: Reply[]): void {
  fetchMock = jest.spyOn(global, 'fetch' as any).mockImplementation(async () => {
    const r = replies.shift() ?? { status: 599, body: 'unexpected request' };
    const status = r.status ?? 200;
    return {
      ok: status < 300, status, statusText: '', headers: { get: () => null },
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body)),
    };
  });
}

function sent(): Array<{ route: string; body?: unknown }> {
  return fetchMock.mock.calls.map((c: any[]) => ({
    route: `${c[1].method} ${new URL(c[0]).pathname.replace('/ATServicesRest/v1.0', '')}`,
    ...(c[1].body !== undefined && { body: JSON.parse(c[1].body) }),
  }));
}

async function call(name: string, args: Record<string, unknown>) {
  const handler = new AutotaskToolHandler(new AutotaskService(config as any, logger), logger);
  const result = await handler.callTool(name, args);
  const raw = result.content[0]!.text as string;
  const json = raw.startsWith('<autotask-data>') ? raw.slice('<autotask-data>\n'.length, raw.indexOf('\n</autotask-data>')) : raw;
  return { isError: result.isError === true, raw, out: JSON.parse(json) };
}

const update = (args: Record<string, unknown>) => call(UPDATE, { id: 7, contractID: 41, ...args });
const NEW = { contractID: 41, title: 'Stage two', amount: 50, dateDue: '2030-02-28', status: 1, isInitialPayment: false };

beforeEach(() => _resetZoneUrlCache());
afterEach(() => jest.restoreAllMocks());

describe('refused before any request', () => {
  test.each([3, 0, '2', null])('status %p on create', async (status) => {
    answer();
    const r = await call(CREATE, { ...NEW, status, confirmReadyToBill: true });
    expect(r.isError).toBe(true);
    expect(r.out.error).toMatch(/1 \(In Progress\) or 2 \(Ready to Bill\)/);
    expect(sent()).toEqual([]);
  });

  test('status 3 on update', async () => {
    answer();
    const r = await update({ status: 3, confirmReadyToBill: true });
    expect(r.isError).toBe(true);
    expect(sent()).toEqual([]);
  });

  test('an update with only id and contractID', async () => {
    answer();
    const r = await update({ confirmReadyToBill: true });
    expect(r.isError).toBe(true);
    expect(r.out.error).toMatch(/No fields to update/);
    expect(sent()).toEqual([]);
  });

  test.each([['isInitialPayment', true], ['organizationalLevelAssociationID', 1], ['createDate', '2030-01-01']])(
    'an update naming %s',
    async (key, value) => {
      answer();
      const r = await update({ title: 'n', [key]: value });
      expect(r.isError).toBe(true);
      expect(sent()).toEqual([]);
    },
  );

  test.each([0, -1, 1.5, '7'])('an update with id %p', async (id) => {
    answer();
    const r = await call(UPDATE, { id, contractID: 41, title: 'n' });
    expect(r.isError).toBe(true);
    expect(sent()).toEqual([]);
  });
});

describe('rule 1: the milestone is read before it is changed', () => {
  test('not found: only the read', async () => {
    answer({ body: { items: [] } });
    const r = await update({ title: 'n' });
    expect(r.isError).toBe(true);
    expect(r.out.error).toMatch(/No contract milestone found.*Nothing was changed/);
    expect(sent()).toEqual([READ]);
  });

  test('on another contract: only the read', async () => {
    answer(found({ contractID: 42 }));
    const r = await update({ title: 'n' });
    expect(r.isError).toBe(true);
    expect(r.out.error).toMatch(/not on contract 41.*Nothing was changed/);
    expect(sent()).toEqual([READ]);
  });

  test.each([{ title: 'n' }, { amount: 1 }, { status: 1 }, { status: 2, confirmReadyToBill: true }])(
    'already Billed, asking %p: only the read',
    async (change) => {
      answer(found({ status: 3 }));
      const r = await update(change);
      expect(r.isError).toBe(true);
      expect(r.out.error).toMatch(/Billed.*Nothing was changed/);
      expect(sent()).toEqual([READ]);
    },
  );

  test('the read fails: no write', async () => {
    answer({ status: 500, body: '{"errors":["Not allowed."]}' });
    const r = await update({ title: 'n' });
    expect(r.isError).toBe(true);
    expect(r.out.error).toMatch(/nothing was changed.*Not allowed/i);
    expect(sent().filter((q) => q.route !== READ.route)).toEqual([]);
  });
});

test('rule 2: one field is changed without sending the others', async () => {
  answer(found(), OK, found({ title: 'n' }));
  const r = await update({ title: 'n' });
  expect(r.isError).toBe(false);
  expect(sent()).toEqual([READ, patch({ title: 'n' }), READ]);
});

describe('rule 3: fields that already hold the value are dropped', () => {
  test.each([
    { dateDue: '2030-01-31' },
    { dateDue: '2030-01-31T00:00:00Z' },
    { dateDue: '2030-01-31T00:00:00.000+00:00' },
    { amount: 100, title: 'Stage one', status: 1, billingCodeID: 4, description: 'd' },
  ])('nothing left of %p: only the read', async (change) => {
    answer(found());
    const r = await update(change);
    expect(r.isError).toBe(false);
    expect(r.out.message).toMatch(/Nothing needs changing/);
    expect(r.out.data.written).toBe(false);
    expect(sent()).toEqual([READ]);
  });

  test('only the changed field is sent', async () => {
    answer(found(), OK, found({ amount: 120 }));
    await update({ title: 'Stage one', amount: 120, dateDue: '2030-01-31' });
    expect(sent()).toEqual([READ, patch({ amount: 120 }), READ]);
  });

  test.each(['2030-02-01', '2030-01-31T09:00:00', '2030-01-31T00:00:00+10:00', 'end of January'])(
    'dateDue %p is kept',
    async (dateDue) => {
      answer(found(), OK, found({ dateDue }));
      await update({ dateDue });
      expect(sent()).toEqual([READ, patch({ dateDue }), READ]);
    },
  );
});

describe('rule 4: confirmation before billing changes', () => {
  test.each([
    ['moving to Ready to Bill', {}, { status: 2 }, { status: { old: 1, new: 2 } }],
    ['a new amount on a Ready to Bill milestone', { status: 2 }, { amount: 120 }, { amount: { old: 100, new: 120 } }],
    ['both fields together', {}, { status: 2, amount: 120 }, { status: { old: 1, new: 2 }, amount: { old: 100, new: 120 } }],
  ])('%s: only the read, and an error showing old and new', async (_what, held, change, changes) => {
    for (const confirmReadyToBill of [undefined, false, 'true', 1]) {
      answer(found(held));
      const r = await update({ ...change, ...(confirmReadyToBill !== undefined && { confirmReadyToBill }) });
      expect(r.isError).toBe(true);
      expect(r.out.error).toMatch(/^Nothing was changed\..*Ask the person.*confirmReadyToBill true/s);
      expect(r.out.changes).toEqual(changes);
      expect(sent()).toEqual([READ]);
      jest.restoreAllMocks();
    }
  });

  test('confirmed: written, and confirmReadyToBill is not sent', async () => {
    answer(found(), OK, found({ status: 2 }));
    const r = await update({ status: 2, confirmReadyToBill: true });
    expect(r.isError).toBe(false);
    expect(sent()).toEqual([READ, patch({ status: 2 }), READ]);
  });

  test.each([
    ['status already 2', { status: 2 }, { status: 2, title: 'n' }, { title: 'n' }],
    ['amount unchanged on Ready to Bill', { status: 2 }, { amount: 100, title: 'n' }, { title: 'n' }],
    ['a new amount while In Progress', {}, { amount: 120 }, { amount: 120 }],
    ['back to In Progress', { status: 2 }, { status: 1 }, { status: 1 }],
  ])('%s needs none', async (_what, held, change, body) => {
    answer(found(held), OK, found({ ...held, ...body }));
    const r = await update(change);
    expect(r.isError).toBe(false);
    expect(sent()).toEqual([READ, patch(body), READ]);
  });

  test('works the same through autotask_execute_tool, with Autotask text marked as data', async () => {
    answer(found({ title: 'held title' }));
    const r = await call('autotask_execute_tool', {
      toolName: UPDATE, arguments: { id: 7, contractID: 41, status: 2, title: 'n' },
    });
    expect(r.isError).toBe(true);
    expect(r.raw.startsWith('<autotask-data>')).toBe(true);
    expect(sent()).toEqual([READ]);
  });
});

describe('rule 5: the milestone is read back', () => {
  test('old, requested and held values are reported', async () => {
    answer(found(), OK, found({ amount: 120, title: 'n' }));
    const r = await update({ amount: 120, title: 'n' });
    expect(r.out.data).toMatchObject({ written: true, verified: true });
    expect(r.out.data.changes).toEqual([
      { field: 'title', old: 'Stage one', requested: 'n', now: 'n' },
      { field: 'amount', old: 100, requested: 120, now: 120 },
    ]);
    expect(sent()).toEqual([READ, patch({ title: 'n', amount: 120 }), READ]);
  });

  test('a difference is said plainly', async () => {
    answer(found(), OK, found());
    const r = await update({ amount: 120 });
    expect(r.out.data.verified).toBe(false);
    expect(r.out.message).toMatch(/does not hold what was requested: amount/);
    expect(sent()).toEqual([READ, patch({ amount: 120 }), READ]);
  });

  test.each([
    ['fails', { status: 500, body: '' }],
    ['finds nothing', { body: { items: [] } }],
  ])('a read-back that %s says accepted, do not resend', async (_what, reply) => {
    answer(found(), OK, reply);
    const r = await update({ amount: 120 });
    expect(r.isError).toBe(false);
    expect(r.out.message).toMatch(/accepted.*could not be read back.*Do not send it again/);
    expect(r.out.data).toMatchObject({ written: true, verified: null });
    expect(sent().filter((q) => q.route.startsWith('PATCH'))).toEqual([patch({ amount: 120 })]);
  });

  test('a refused write is an error with no read-back', async () => {
    answer(found(), { status: 500, body: '{"errors":["Not allowed."]}' });
    const r = await update({ amount: 120 });
    expect(r.isError).toBe(true);
    expect(sent()).toEqual([READ, patch({ amount: 120 })]);
  });

  test('a PATCH 404 is not retried as a PUT', async () => {
    answer(found(), { status: 404, body: 'not found' });
    const r = await update({ title: 'n' });
    expect(r.isError).toBe(true);
    expect(sent()).toEqual([READ, patch({ title: 'n' })]);
  });
});

describe('rule 6: creating as Ready to Bill', () => {
  test.each([undefined, false, 'true'])('confirmReadyToBill %p sends nothing', async (confirmReadyToBill) => {
    answer();
    const r = await call(CREATE, { ...NEW, status: 2, ...(confirmReadyToBill !== undefined && { confirmReadyToBill }) });
    expect(r.isError).toBe(true);
    expect(r.out.error).toMatch(/^Nothing was changed\..*Ask the person.*confirmReadyToBill true/s);
    expect(r.out.wouldCreate).toEqual({ ...NEW, status: 2 });
    expect(sent()).toEqual([]);
  });

  test('confirmed: created, and confirmReadyToBill is not sent', async () => {
    answer(OK);
    const r = await call(CREATE, { ...NEW, status: 2, confirmReadyToBill: true });
    expect(r.isError).toBe(false);
    expect(sent()).toEqual([{ route: 'POST /Contracts/41/Milestones', body: { ...NEW, status: 2 } }]);
  });

  test('In Progress needs no confirmation, and optional fields are sent', async () => {
    const all = { ...NEW, description: 'x', billingCodeID: 4, organizationalLevelAssociationID: 5 };
    answer(OK);
    const r = await call(CREATE, all);
    expect(r.isError).toBe(false);
    expect(sent()).toEqual([{ route: 'POST /Contracts/41/Milestones', body: all }]);
  });
});

test('rule 7: accepted without an ID is not an error, and is sent once', async () => {
  answer({ body: {} });
  const r = await call(CREATE, NEW);
  expect(r.isError).toBe(false);
  expect(r.out.message).toMatch(/accepted this change.*Do not send it again/s);
  expect(sent()).toEqual([{ route: 'POST /Contracts/41/Milestones', body: NEW }]);
});

describe('rule 8: the descriptions', () => {
  test.each([CREATE, UPDATE])('%s says how to find an id and names the status values', (name) => {
    const def = TOOL_DEFINITIONS.find((t) => t.name === name)!;
    expect(def.description).toContain('autotask_raw_request');
    expect(def.description).toContain('POST');
    expect(def.description).toContain('/ContractMilestones/query');
    expect(def.description).toContain('{"filter":[{"op":"eq","field":"contractID","value":<contractID>}]}');
    expect(def.description).toMatch(/1 In Progress.*2 Ready to Bill.*3 Billed/);
    expect(def.description).toMatch(/only .*when the person asked/i);
    expect(def.inputSchema.properties.status.enum).toEqual([1, 2]);
    expect(def.inputSchema.properties.confirmReadyToBill.type).toBe('boolean');
    const raw = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_raw_request')!;
    expect(Object.keys(raw.inputSchema.properties)).toEqual(expect.arrayContaining(['method', 'path', 'body']));
  });

  test('autotask_raw_request says it is for reading', () => {
    const raw = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_raw_request')!;
    expect(raw.description).toMatch(/reading endpoints/);
    expect(raw.description).toMatch(/changes need a typed tool/i);
    expect(raw.description).toMatch(/may refuse raw changes/);
    expect(raw.inputSchema.properties.method.enum).toEqual(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']);
  });
});
