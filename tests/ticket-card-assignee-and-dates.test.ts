// Ticket card faults: (1) "Assigned: Unassigned" on an assigned ticket because
// an empty resource cache skipped the direct lookup; (2) card dates had no year.

import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { MappingService, _resetTenantCacheStore, UNKNOWN_RESOURCE_NAME } from '../src/utils/mapping.service';
import { buildTicketCard } from '../src/handlers/card.builder';
import { formatCardDate } from '../src/ui-shared/format-date';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');
const mockConfig: McpServerConfig = {
  name: 'test-server',
  version: '1.0.0',
  autotask: { username: 'test-username', secret: 'test-secret', integrationCode: 'test-integration-code' },
};

beforeEach(() => _resetTenantCacheStore());

function ticket(overrides: Record<string, unknown> = {}) {
  return {
    id: 1001,
    ticketNumber: 'T20990101.0001',
    title: 'Example ticket',
    status: 1,
    priority: 2,
    queueID: 8,
    companyID: 0,
    assignedResourceID: 777,
    ...overrides,
  };
}

function setupHandler(getResource: jest.Mock) {
  const service = new AutotaskService(mockConfig, logger);
  jest.spyOn(service, 'getTicket').mockResolvedValue(ticket() as any);
  jest.spyOn(service, 'searchTicketNotes').mockResolvedValue([] as any);
  jest.spyOn(service, 'getContact').mockResolvedValue(null as any);
  jest.spyOn(service, 'getCompany').mockResolvedValue({ id: 0, companyName: 'Example Co' } as any);
  // The resource LIST fails, so the cache stays empty (the live fault).
  jest.spyOn(service, 'searchResources').mockRejectedValue(new Error('list not permitted'));
  jest.spyOn(service, 'listAllCompanies' as any).mockResolvedValue([] as any);
  jest.spyOn(service, 'getResource').mockImplementation(getResource as any);
  const handler = new AutotaskToolHandler(service, logger);
  jest.spyOn((handler as any).picklistCache, 'getPicklistValues').mockResolvedValue([]);
  return handler;
}

describe('get_ticket_details assignee resolution', () => {
  it('sets assignedTo from a direct resource lookup when the resource cache is empty', async () => {
    const getResource = jest.fn().mockResolvedValue({ id: 777, firstName: 'Sam', lastName: 'Example' });
    const handler = setupHandler(getResource);
    const result: any = await handler.callTool('autotask_get_ticket_details', { ticketID: 1001 });
    expect(result.isError).toBeFalsy();
    expect(getResource).toHaveBeenCalledWith(777);
    expect(result.structuredContent.data.assignedTo).toBe('Sam Example');
    expect(result.structuredContent.data._card.assignedTo).toBe('Sam Example');
    expect(result.structuredContent.data._card.assigned).toBe(true);
  });

  it('a failed lookup still succeeds, with no resolved name but assigned=true', async () => {
    const getResource = jest.fn().mockRejectedValue(new Error('403'));
    const handler = setupHandler(getResource);
    const result: any = await handler.callTool('autotask_get_ticket_details', { ticketID: 1001 });
    expect(result.isError).toBeFalsy();
    const card = result.structuredContent.data._card;
    expect(card.assignedTo).toBeUndefined();
    expect(card.assigned).toBe(true);
  });

  it('MappingService.getResourceName falls through to the direct get when the cache is empty', async () => {
    const service = new AutotaskService(mockConfig, logger);
    jest.spyOn(service, 'searchResources').mockResolvedValue([] as any);
    jest.spyOn(service, 'getResource').mockResolvedValue({ id: 5, firstName: 'Pat', lastName: 'Sample' } as any);
    const m = await MappingService.create(service, logger, { lazyLoading: false, tenantKey: 'x|1' });
    expect(await m.getResourceName(5)).toBe('Pat Sample');
  });
});

describe('buildTicketCard assignee state', () => {
  const picklists = { getPicklistValues: jest.fn(async () => []) };
  const service = { searchTicketNotes: jest.fn(async () => []) };
  const build = (t: Record<string, unknown>) =>
    buildTicketCard(t, picklists as never, service as never, logger);

  it('no assignee id: assigned is false and there is no name', async () => {
    for (const t of [ticket({ assignedResourceID: null }), ticket({ assignedResourceID: undefined })]) {
      const card = await build(t);
      expect(card?.assigned).toBe(false);
      expect(card?.assignedTo).toBeUndefined();
    }
  });

  it('id set but name unresolved: assigned is true and there is no name', async () => {
    const card = await build(ticket());
    expect(card?.assigned).toBe(true);
    expect(card?.assignedTo).toBeUndefined();
  });

  it('the unresolved-resource placeholder is not shown as a name', async () => {
    const card = await build(ticket({ assignedTo: UNKNOWN_RESOURCE_NAME }));
    expect(card?.assigned).toBe(true);
    expect(card?.assignedTo).toBeUndefined();
  });

  it('id and name: both carried', async () => {
    const card = await build(ticket({ assignedTo: 'Sam Example' }));
    expect(card?.assigned).toBe(true);
    expect(card?.assignedTo).toBe('Sam Example');
  });
});

describe('formatCardDate', () => {
  const now = new Date(2026, 11, 5, 10, 0, 0);
  it('adds the year for a date in another year', () => {
    expect(formatCardDate(new Date(2025, 2, 14, 12, 0).toISOString(), now, 'en-NZ')).toMatch(/2025/);
    expect(formatCardDate(new Date(2027, 0, 2, 12, 0).toISOString(), now, 'en-NZ')).toMatch(/2027/);
  });
  it('omits the year for a date in the current year', () => {
    expect(formatCardDate(new Date(2026, 2, 14, 12, 0).toISOString(), now, 'en-NZ')).not.toMatch(/2026/);
  });
  it('returns unparseable input unchanged', () => {
    expect(formatCardDate('not a date', now)).toBe('not a date');
  });
});
