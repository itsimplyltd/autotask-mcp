// "Open in Autotask" card links: web base derivation and validation, and the
// webBase field on the ticket and confirm card payloads. Invented values only.

import {
  autotaskWebBaseFromApiUrl,
  resolveAutotaskWebBase,
  safeAutotaskWebBase,
} from '../src/utils/web-url';
import { ticketUrl } from '../src/ui-shared/autotask-link';
import { AutotaskService } from '../src/services/autotask.service';
import { buildTicketCard } from '../src/handlers/card.builder';
import { buildTicketDraft, buildTimeEntryDraft } from '../src/handlers/confirm.builder';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');

function serviceFor(apiUrl: string | undefined): AutotaskService {
  const config: McpServerConfig = {
    name: 'test-server',
    version: '0.0.0',
    autotask: { username: 'user@example.com', secret: 's', integrationCode: 'c', ...(apiUrl ? { apiUrl } : {}) },
  };
  return new AutotaskService(config, logger);
}

const savedEnv = process.env.AUTOTASK_WEB_URL;
beforeEach(() => {
  delete process.env.AUTOTASK_WEB_URL;
});
afterAll(() => {
  if (savedEnv === undefined) delete process.env.AUTOTASK_WEB_URL;
  else process.env.AUTOTASK_WEB_URL = savedEnv;
});

describe('autotaskWebBaseFromApiUrl', () => {
  it('maps a zone API host to its web host', () => {
    expect(autotaskWebBaseFromApiUrl('https://webservices29.autotask.net/ATServicesRest/v1.0/')).toBe(
      'https://ww29.autotask.net',
    );
    expect(autotaskWebBaseFromApiUrl('https://webservices5.autotask.net/ATServicesRest/')).toBe(
      'https://ww5.autotask.net',
    );
  });

  it('returns undefined for hosts that do not match', () => {
    expect(autotaskWebBaseFromApiUrl('https://example.com/ATServicesRest/')).toBeUndefined();
    expect(autotaskWebBaseFromApiUrl('https://webservices.autotask.net/x')).toBeUndefined();
    expect(autotaskWebBaseFromApiUrl('https://webservices29.autotask.net.evil.test/x')).toBeUndefined();
    expect(autotaskWebBaseFromApiUrl('not a url')).toBeUndefined();
  });
});

describe('safeAutotaskWebBase', () => {
  it('accepts an https autotask.net host and returns the origin only', () => {
    expect(safeAutotaskWebBase('https://ww29.autotask.net')).toBe('https://ww29.autotask.net');
    expect(safeAutotaskWebBase('https://ww29.autotask.net/some/path/')).toBe('https://ww29.autotask.net');
  });

  it.each([
    ['http scheme', 'http://ww29.autotask.net'],
    ['look-alike suffix', 'https://ww29.autotask.net.evil.test'],
    ['look-alike prefix', 'https://evilautotask.net'],
    ['credentials', 'https://user:pw@ww29.autotask.net'],
    ['port', 'https://ww29.autotask.net:8443'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['empty', ''],
    ['overlong', 'https://ww29.autotask.net/' + 'a'.repeat(250)],
  ])('rejects %s', (_label, value) => {
    expect(safeAutotaskWebBase(value)).toBeUndefined();
  });

  it('rejects non-strings', () => {
    for (const v of [undefined, null, 29, {}, ['https://ww29.autotask.net']]) {
      expect(safeAutotaskWebBase(v)).toBeUndefined();
    }
  });
});

describe('resolveAutotaskWebBase', () => {
  const api = 'https://webservices29.autotask.net/ATServicesRest/';
  it('derives from the API URL', () => {
    expect(resolveAutotaskWebBase({}, api)).toBe('https://ww29.autotask.net');
  });
  it('lets a valid AUTOTASK_WEB_URL win', () => {
    expect(resolveAutotaskWebBase({ AUTOTASK_WEB_URL: 'https://ww3.autotask.net' }, api)).toBe(
      'https://ww3.autotask.net',
    );
  });
  it('ignores an invalid override and falls back to the API URL', () => {
    expect(resolveAutotaskWebBase({ AUTOTASK_WEB_URL: 'http://evil.test' }, api)).toBe('https://ww29.autotask.net');
  });
  it('is undefined with neither', () => {
    expect(resolveAutotaskWebBase({}, undefined)).toBeUndefined();
    expect(resolveAutotaskWebBase({}, 'https://example.com/')).toBeUndefined();
  });
});

describe('ticketUrl', () => {
  it('composes the ticket detail URL from the internal id', () => {
    expect(ticketUrl('https://ww29.autotask.net', 5001)).toBe(
      'https://ww29.autotask.net/Mvc/ServiceDesk/TicketDetail.mvc?workspace=False&ticketId=5001',
    );
  });
  it('refuses a missing base or a non-positive-integer id', () => {
    expect(ticketUrl(undefined, 5001)).toBeNull();
    for (const id of [0, -1, 1.5, '5001', null, undefined, NaN]) {
      expect(ticketUrl('https://ww29.autotask.net', id)).toBeNull();
    }
  });
});

describe('AutotaskService.getWebBase', () => {
  it('derives from the configured API URL', async () => {
    const svc = serviceFor('https://webservices29.autotask.net/ATServicesRest/');
    expect(await svc.getWebBase()).toBe('https://ww29.autotask.net');
  });
  it('is undefined for an unrecognised API host', async () => {
    expect(await serviceFor('https://example.com/ATServicesRest/').getWebBase()).toBeUndefined();
  });
  it('honours AUTOTASK_WEB_URL', async () => {
    process.env.AUTOTASK_WEB_URL = 'https://ww3.autotask.net';
    expect(await serviceFor('https://example.com/ATServicesRest/').getWebBase()).toBe('https://ww3.autotask.net');
  });
});

describe('card payloads carry webBase', () => {
  const picklists = { getPicklistValues: jest.fn(async () => []) } as any;
  const notes = { notes: [] } as any;
  const ticket = { id: 5001, ticketNumber: 'T20990101.0001', title: 'Example ticket', status: 1 };

  it('ticket card includes webBase when known and omits it otherwise', async () => {
    const withBase = await buildTicketCard(
      ticket, picklists, { getWebBase: async () => 'https://ww29.autotask.net' } as any, logger, notes,
    );
    expect(withBase?.webBase).toBe('https://ww29.autotask.net');
    const without = await buildTicketCard(ticket, picklists, { getWebBase: async () => undefined } as any, logger, notes);
    expect(without && 'webBase' in without).toBe(false);
    const noMethod = await buildTicketCard(ticket, picklists, {} as any, logger, notes);
    expect(noMethod && 'webBase' in noMethod).toBe(false);
  });

  function confirmService(webBase: string | undefined) {
    return {
      getWebBase: async () => webBase,
      getCompany: async () => ({ companyName: 'Example Co' }),
      getContact: async () => null,
      getResource: async () => ({ firstName: 'Alex', lastName: 'Example' }),
      getTicket: async () => ({ id: 5001, ticketNumber: 'T20990101.0001', title: 'Example', status: 1 }),
      getTask: async () => null,
      searchResourceRoles: async () => [],
      resolveRoleForResource: async () => 7,
      resolveResourceByName: async () => ({ id: 12 }),
      resolveCallerResourceId: async () => 12,
      getWorkTypeBillingCodes: async () => [],
      getInternalBillingCodeNames: async () => [],
      searchTimeEntries: async () => [],
    } as any;
  }
  const deps = (service: any) => ({ service, picklists, logger, now: new Date('2026-12-05T00:00:00Z') });
  const TICKET_ARGS = { companyID: 900, title: 'Example', description: 'd', queueID: 30, dueDateTime: '2026-12-10T17:00:00Z' };
  const ENTRY = { ticketID: 5001, resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: 'x' };

  it('confirm ticket card includes webBase when known and omits it otherwise', async () => {
    const withBase = await buildTicketDraft({ ...TICKET_ARGS }, deps(confirmService('https://ww29.autotask.net')));
    expect(withBase._card.webBase).toBe('https://ww29.autotask.net');
    const without = await buildTicketDraft({ ...TICKET_ARGS }, deps(confirmService(undefined)));
    expect('webBase' in without._card).toBe(false);
  });

  it('confirm time entry card includes webBase when known and omits it otherwise', async () => {
    const withBase = await buildTimeEntryDraft({ ...ENTRY }, deps(confirmService('https://ww29.autotask.net')));
    expect(withBase._card.webBase).toBe('https://ww29.autotask.net');
    expect(withBase._card.args.ticketID).toBe(5001);
    const without = await buildTimeEntryDraft({ ...ENTRY }, deps(confirmService(undefined)));
    expect('webBase' in without._card).toBe(false);
  });
});
