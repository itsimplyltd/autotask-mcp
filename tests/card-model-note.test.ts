// Ticket card faults: (1) "Assigned: Unassigned" on an assigned ticket because
// an empty resource cache skipped the direct lookup; (2) card dates had no year.

import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';

const logger = new Logger('error');
const mockConfig: McpServerConfig = {
  name: 'test-server',
  version: '1.0.0',
  autotask: { username: 'test-username', secret: 'test-secret', integrationCode: 'test-integration-code' },
};

import {
  TICKET_CARD_MODEL_NOTE,
  CONFIRM_CARD_MODEL_NOTE,
  withCardModelNote,
} from '../src/handlers/card.builder';

const base = (card: unknown) => ({
  content: [{ type: 'text' as const, text: 'first item' }],
  _meta: { 'itsl/card': card } as Record<string, unknown>,
});

describe('withCardModelNote (helper)', () => {
  it('adds the ticket note as a second item for a ticket card', () => {
    const r = withCardModelNote(base({ id: 1, ticketNumber: 'T1' }));
    expect(r.content).toHaveLength(2);
    expect(r.content[0].text).toBe('first item');
    expect(r.content[1]).toEqual({ type: 'text', text: TICKET_CARD_MODEL_NOTE });
  });

  it('adds the confirm note for a confirm card', () => {
    const r = withCardModelNote(base({ kind: 'ticket', createTool: 'autotask_create_ticket' }));
    expect(r.content[0].text).toBe('first item');
    expect(r.content[1].text).toBe(CONFIRM_CARD_MODEL_NOTE);
  });

  it('leaves a result without a _card unchanged', () => {
    const input = { content: [{ type: 'text' as const, text: 'first item' }], _meta: { 'itsl/record': { id: 5 } } };
    const r = withCardModelNote(input);
    expect(r.content).toEqual([{ type: 'text', text: 'first item' }]);
    expect(withCardModelNote({ content: [{ type: 'text' as const, text: 'x' }] }).content).toHaveLength(1);
  });

  it('ignores a card left in structuredContent (keys off _meta only)', () => {
    const r = withCardModelNote({
      content: [{ type: 'text' as const, text: 'first item' }],
      structuredContent: { data: { _card: { id: 1 } } },
    } as any);
    expect(r.content).toHaveLength(1);
  });

  it('does not mutate its input', () => {
    const input = base({ id: 1 });
    withCardModelNote(input);
    expect(input.content).toHaveLength(1);
  });
});

describe('card model note through the tool handler', () => {
  afterEach(() => jest.restoreAllMocks());

  function makeHandler() {
    const service = new AutotaskService(mockConfig, logger);
    jest.spyOn(service as any, 'ensureClient').mockRejectedValue(new Error('no network in tests'));
    jest.spyOn(service, 'getTicket').mockResolvedValue({
      id: 1001, ticketNumber: 'T20990101.0001', title: 'Example ticket', status: 1, priority: 2, queueID: 8, companyID: 0,
    } as any);
    jest.spyOn(service, 'searchTicketNotes').mockResolvedValue([] as any);
    jest.spyOn(service, 'getContact').mockResolvedValue(null as any);
    jest.spyOn(service, 'getCompany').mockResolvedValue({ id: 900, companyName: 'Example Co' } as any);
    jest.spyOn(service, 'searchResources').mockResolvedValue([] as any);
    jest.spyOn(service, 'getFieldInfo').mockResolvedValue([] as any);
    jest.spyOn(service, 'listAllCompanies' as any).mockResolvedValue([] as any);
    const handler = new AutotaskToolHandler(service, logger);
    jest.spyOn((handler as any).picklistCache, 'getPicklistValues').mockResolvedValue([]);
    return { service, handler };
  }

  it('autotask_get_ticket_details: ticket note second, first item untouched', async () => {
    const { handler } = makeHandler();
    const result: any = await handler.callTool('autotask_get_ticket_details', { ticketID: 1001 });
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(2);
    expect(result.content[0].text).toContain('<autotask-data>');
    expect(result.content[0].text).not.toContain('Display note');
    expect(result.content[1]).toEqual({ type: 'text', text: TICKET_CARD_MODEL_NOTE });
    expect(result.structuredContent).toBeUndefined();
    expect(result._meta['itsl/card']).toMatchObject({ id: 1001, ticketNumber: 'T20990101.0001' });
    expect(result._meta['itsl/record']).toEqual({ id: 1001, companyID: 0 });
    expect(result.content[result.content.length - 1].text).not.toContain('autotask-data');
  });

  it('autotask_preview_ticket: confirm note second, first item untouched', async () => {
    const { handler } = makeHandler();
    const result: any = await handler.callTool('autotask_preview_ticket', {
      companyID: 900, title: 'T', description: 'D', dueDateTime: '2026-12-10T17:00:00Z',
    });
    expect(result.isError).toBeFalsy();
    expect(result.content).toHaveLength(2);
    expect(result.content[0].text).toContain('<autotask-data>');
    expect(result.content[1]).toEqual({ type: 'text', text: CONFIRM_CARD_MODEL_NOTE });
    expect(result.structuredContent).toBeUndefined();
    expect(result._meta['itsl/card']).toMatchObject({ kind: 'ticket', createTool: 'autotask_create_ticket' });
    expect(result._meta['itsl/record']).toEqual({ companyID: 900 });
    for (const v of Object.values(result._meta['itsl/record'])) expect(typeof v).toBe('number');
  });

  it('a tool without a card keeps a single content item', async () => {
    const { service, handler } = makeHandler();
    jest.spyOn(service, 'createTimeEntry').mockResolvedValue(4242);
    jest.spyOn(service, 'getTicket').mockResolvedValue({ id: 5001, assignedResourceID: 12, assignedResourceRoleID: 7 } as any);
    const r = await handler.callTool('autotask_create_time_entry', {
      ticketID: 5001, resourceID: 12, dateWorked: '2026-12-04', hoursWorked: 1, summaryNotes: 'x', billingCodeID: 102,
    });
    expect(r.content).toHaveLength(1);
  });
});
