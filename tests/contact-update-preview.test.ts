// autotask_update_contact previews before it writes. Made-up ids and values only.

jest.mock('autotask-node', () => ({
  AutotaskClient: { create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')) },
}));

import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { CONTACT_IDENTITY_WARNING, CONTACT_UPDATE_FIELDS, rawContactWriteRefusal, updateContactGuarded } from '../src/handlers/contact-update';
import { buildContactDraft } from '../src/handlers/confirm.builder';
import { TOOL_DEFINITIONS } from '../src/handlers/tool.definitions';
import { AutotaskService } from '../src/services/autotask.service';
import { AutotaskHttpClient } from '../src/services/autotask-http';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');
const config: McpServerConfig = {
  name: 'test-server', version: '0.0.0',
  autotask: { username: 'user@example.com', secret: 'secret', integrationCode: 'code', apiUrl: 'https://webservices2.autotask.net/ATServicesRest/' },
};
const HELD = {
  id: 7, companyID: 900, firstName: 'Pat', lastName: 'Able', title: 'Manager', emailAddress: 'pat@example.com', phone: '03 555 0100',
  isActive: 1, primaryContact: false, lastModifiedDate: '2026-01-01T00:00:00Z', userDefinedFields: [{ name: 'Badge', value: '1' }, { name: 'Floor', value: '2' }],
};

function setup(save: (held: any, updates: any) => any = (held, u) => ({ ...held, ...u })) {
  const service = new AutotaskService(config, logger);
  jest.spyOn(service as any, 'ensureClient').mockRejectedValue(new Error('no network in tests'));
  const state: { held: any } = { held: { ...HELD } };
  jest.spyOn(service, 'getContact').mockImplementation(async () => state.held);
  jest.spyOn(service, 'getCompany').mockResolvedValue({ id: 900, companyName: 'Acme' } as any);
  const write = jest.spyOn(service, 'updateContact').mockImplementation(async (_id, u) => { state.held = save(state.held, u); });
  const raw = jest.spyOn(service, 'rawRequest').mockResolvedValue({});
  const handler = new AutotaskToolHandler(service, logger);
  const call = async (args: Record<string, any>, tool = 'autotask_update_contact') => {
    const r = await handler.callTool(tool, args);
    const text = r.content[0]!.text ?? '';
    const inner = /^<autotask-data>\n([\s\S]*?)\n<\/autotask-data>/.exec(text)?.[1] ?? text;
    return { error: r.isError === true, text, body: () => JSON.parse(inner) };
  };
  const confirm = async (args: Record<string, any>) => {
    const p = await call(args);
    return call({ ...args, confirm: true, preview_token: p.body().data.preview_token });
  };
  return { state, write, raw, call, confirm };
}
afterEach(() => jest.restoreAllMocks());

describe('autotask_update_contact', () => {
  it('writes nothing on a plain call, and shows who, where, before and after', async () => {
    const { call, write } = setup();
    const { data } = (await call({ id: 7, title: 'Director', phone: '03 555 0199' })).body();
    expect(data).toMatchObject({
      preview: true, written: false, contact: 'Pat Able', company: 'Acme',
      changes: { title: { before: 'Manager', after: 'Director' }, phone: { before: '03 555 0100', after: '03 555 0199' } },
    });
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    [{ emailAddress: 'new@example.com' }, true], [{ phone: '' }, true], [{ mobilePhone: '021 555 010' }, true],
    [{ title: 'Director' }, false], [{ phone: '03 555 0100', title: 'Director' }, false],
  ])('warns about details used to check who is asking only when they change: %j', async (args, warned) => {
    const { data } = (await setup().call({ id: 7, ...args })).body();
    expect(data.warnings.includes(CONTACT_IDENTITY_WARNING)).toBe(warned);
  });

  it('says plainly when active or primary changes', async () => {
    const { data } = (await setup().call({ id: 7, isActive: false, primaryContact: true })).body();
    expect(data.warnings).toEqual(['This makes the contact inactive.', 'This makes them the primary contact for their company.']);
  });

  it('confirms with the token, sends only what differs, and reads it back', async () => {
    const { confirm, write } = setup();
    const r = await confirm({ id: 7, firstName: 'Pat', title: 'Director', isActive: true, userDefinedFields: [{ name: 'Badge', value: '1' }, { name: 'Floor', value: '3' }] });
    expect(write).toHaveBeenCalledWith(7, { title: 'Director', userDefinedFields: [{ name: 'Floor', value: '3' }] });
    expect(r.body().data).toMatchObject({ written: true, verified: true, differences: [] });
  });

  it('sends isActive as the integer Autotask holds, and still verifies it', async () => {
    const { confirm, write } = setup();
    const r = await confirm({ id: 7, isActive: false });
    expect(write).toHaveBeenCalledWith(7, { isActive: 0 });
    expect(r.body().data).toMatchObject({ written: true, verified: true });
  });

  it('refuses a confirm with no token, a made-up token, or other arguments', async () => {
    const { call, write } = setup();
    const token = (await call({ id: 7, title: 'Director' })).body().data.preview_token;
    for (const args of [{ title: 'Director' }, { title: 'Director', preview_token: 'x' }, { phone: '03 555 0199', preview_token: token }]) {
      const r = await call({ id: 7, ...args, confirm: true });
      expect(r.error).toBe(true);
      expect(r.text).toContain('Nothing was written');
    }
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses a confirm when the contact changed since, even if lastModifiedDate did not move', async () => {
    const { call, state, write } = setup();
    const token = (await call({ id: 7, title: 'Director' })).body().data.preview_token;
    state.held = { ...HELD, phone: '03 555 0111' };
    expect((await call({ id: 7, title: 'Director', confirm: true, preview_token: token })).text).toContain('changed since');
    expect(write).not.toHaveBeenCalled();
  });

  it('reports what was not saved as sent, but accepts phone spacing', async () => {
    const lost = await setup((held) => held).confirm({ id: 7, title: 'Director' });
    expect(lost.body().data).toMatchObject({ verified: false, differences: [{ field: 'title', expected: 'Director', found: 'Manager' }] });
    const spaced = await setup((held) => ({ ...held, phone: '035550199' })).confirm({ id: 7, phone: '03 555 0199' });
    expect(spaced.body().data.verified).toBe(true);
  });

  it('refuses a confirm when the contact moved to another company since the preview', async () => {
    const { call, state, write } = setup();
    const token = (await call({ id: 7, title: 'Director' })).body().data.preview_token;
    state.held = { ...HELD, companyID: 901 };
    expect((await call({ id: 7, title: 'Director', confirm: true, preview_token: token })).text).toContain('changed since');
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    [[{ name: 'Badge', value: '1' }, { name: 'Badge', value: '2' }], 'more than once'],
    [[{ name: 'Badge', value: '1' }, { name: ' badge', value: '2' }], 'more than once'],
    [[{ name: 'Badge', value: '1', extra: 'x' }], '{ name, value }'],
  ])('refuses custom fields the preview could not show in full: %j', async (userDefinedFields, why) => {
    const { write } = setup();
    const service: any = { getContact: async () => HELD, getCompany: async () => null, updateContact: write };
    await expect(updateContactGuarded({ id: 7, userDefinedFields }, service)).rejects.toThrow(why);
    expect(write).not.toHaveBeenCalled();
  });

  it('refuses fields that are not in its schema, and works the same through autotask_execute_tool', async () => {
    const { call, write } = setup();
    for (const key of ['emailAddress2', 'faxNumber', 'alternatePhone', 'companyID']) {
      const r = await call({ id: 7, [key]: 1 });
      expect(r.error).toBe(true);
      expect(r.text).toContain(key);
    }
    const nested = await call({ toolName: 'autotask_update_contact', arguments: { id: 7, title: 'Director' } }, 'autotask_execute_tool');
    expect(nested.body().data.preview).toBe(true);
    expect(write).not.toHaveBeenCalled();
  });

  it('declares exactly the fields it accepts', () => {
    const props = TOOL_DEFINITIONS.find((t) => t.name === 'autotask_update_contact')!.inputSchema.properties!;
    expect(Object.keys(props).sort()).toEqual([...CONTACT_UPDATE_FIELDS, 'id', 'confirm', 'preview_token'].sort());
  });
});

describe('contact writes through autotask_raw_request', () => {
  it.each([
    ['PATCH', '/Contacts'], ['patch', '/contacts/'], ['PUT', '/Contacts/7'], ['POST', '/Companies/900/Contacts'], ['PATCH', '/Companies/900//Contacts'],
    ['DELETE', '/Companies/900/Contacts/7'], ['POST', '/%43ontacts'], ['POST', '/Companies/900%2FContacts'], ['PATCH', '/Contacts/query'], ['POST', '/Companies/900/Contacts/query'], ['PATCH', '/%zz'],
  ])('refuses %s %s', async (method, path) => {
    const { call, raw } = setup();
    expect((await call({ method, path, body: { id: 7 } }, 'autotask_raw_request')).error).toBe(true);
    expect(raw).not.toHaveBeenCalled();
  });

  it.each([['GET', '/Contacts/7'], ['POST', '/Contacts/query'], ['POST', '/Contacts/query/count'], ['PATCH', '/Tickets'], ['POST', '/Tickets/5/AdditionalContacts']])('allows %s %s', (method, path) => {
    expect(rawContactWriteRefusal(method, path)).toBeNull();
  });
});

describe('raw request paths are sent as they were checked', () => {
  const send = async (method: string, path: string) => {
    const http = new AutotaskHttpClient('u', 's', 'c', 'https://webservices2.autotask.net/ATServicesRest/', logger);
    const request = jest.spyOn(http as any, 'request').mockResolvedValue({});
    jest.spyOn(http as any, 'baseUrl').mockResolvedValue('https://webservices2.autotask.net/ATServicesRest/v1.0');
    try { await http.rawRequest(method, path, {}); } catch { /* refused */ }
    return request.mock.calls.length > 0;
  };
  it.each(['/Con\ttacts', '/Con\ntacts', '/Con\rtacts', '/Contacts\u0000', '/Contacts ', '/Contacts.', '/%2543ontacts', '/Contacts%20', '/Con-tacts', '/Contacts;x'])('refuses PATCH %j', async (path) => {
    expect(await send('PATCH', path)).toBe(false);
  });
  it.each(['/Ticket\tHistory/query', '/Tickets/1\n', '/Tickets/1 '])('refuses GET %j', async (path) => {
    expect(await send('GET', path)).toBe(false);
  });
  it.each([['PATCH', '/Tickets'], ['POST', '/Tickets/5/AdditionalContacts'], ['POST', '/Companies/query/next?paging=%7B%7D'], ['GET', '/Tickets/query?search=%7B%7D']])('sends %s %s', async (method, path) => {
    expect(await send(method, path)).toBe(true);
  });
});

describe('autotask_preview_contact', () => {
  it('warns when the new contact has an email address or phone number, and only then', async () => {
    const deps: any = { service: { getCompany: async () => ({ companyName: 'Acme' }), searchContacts: async () => [] }, logger, picklists: { getFields: async () => [] } };
    const draft = (extra: object) => buildContactDraft({ companyID: 900, firstName: 'Pat', lastName: 'Able', ...extra }, deps);
    expect((await draft({ phone: '03 555 0100' })).warnings).toContain(CONTACT_IDENTITY_WARNING);
    expect((await draft({ emailAddress: 'pat@example.com' })).warnings).toContain(CONTACT_IDENTITY_WARNING);
    expect((await draft({ title: 'Manager' })).warnings).not.toContain(CONTACT_IDENTITY_WARNING);
  });
});
