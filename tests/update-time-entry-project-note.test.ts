// Tests for autotask_update_time_entry and autotask_update_project_note.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API'))
  }
}));

import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';
import { _resetZoneUrlCache } from '../src/utils/config';

const logger = new Logger('error');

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

function mockFetchOk(body: unknown): jest.SpyInstance {
  return jest.spyOn(global, 'fetch' as any).mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => null },
    text: async () => JSON.stringify(body),
  } as unknown as Response);
}

function route(fetchMock: jest.SpyInstance, i = 0): string {
  const c = fetchMock.mock.calls[i] as any[];
  return `${(c[1] as RequestInit).method} ${new URL(c[0] as string).pathname}`;
}
function body(fetchMock: jest.SpyInstance, i = 0): any {
  return JSON.parse((fetchMock.mock.calls[i][1] as RequestInit).body as string);
}

beforeEach(() => {
  _resetZoneUrlCache();
});
afterEach(() => {
  jest.restoreAllMocks();
});

function makeHandler() {
  const service = new AutotaskService(config, logger);
  return { service, handler: new AutotaskToolHandler(service, logger) };
}

describe('tool definitions', () => {
  test('autotask_update_time_entry has exactly the agreed input keys, and is a write tool', () => {
    const tool = TOOL_DEFINITIONS.find(t => t.name === 'autotask_update_time_entry')!;
    expect(tool).toBeDefined();
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(
      ['dateWorked', 'endDateTime', 'hoursWorked', 'id', 'internalNotes', 'roleID', 'roleName', 'startDateTime', 'summaryNotes']
    );
    expect(tool.inputSchema.required).toEqual(['id']);
    expect(tool.annotations?.readOnlyHint).toBe(false);
    expect(TOOL_CATEGORIES.time_and_billing.tools).toContain('autotask_update_time_entry');
  });

  test('autotask_update_project_note has exactly the agreed input keys, and is a write tool', () => {
    const tool = TOOL_DEFINITIONS.find(t => t.name === 'autotask_update_project_note')!;
    expect(tool).toBeDefined();
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(
      ['description', 'noteId', 'noteType', 'projectId', 'publish', 'title']
    );
    expect(tool.inputSchema.required).toEqual(['projectId', 'noteId']);
    expect(tool.annotations?.readOnlyHint).toBe(false);
    expect(TOOL_CATEGORIES.projects.tools).toContain('autotask_update_project_note');
  });

  test('no ticket-note update tool exists', () => {
    expect(TOOL_DEFINITIONS.find(t => t.name === 'autotask_update_ticket_note')).toBeUndefined();
  });
});

describe('autotask_update_time_entry', () => {
  test('PATCHes /TimeEntries with id plus only the supplied fields', async () => {
    const fetchMock = mockFetchOk({ itemId: 55 });
    const { handler } = makeHandler();
    const result = await handler.callTool('autotask_update_time_entry', { id: 55, hoursWorked: 2.5, summaryNotes: 'fixed' });
    expect(result.isError).toBeFalsy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(route(fetchMock)).toBe('PATCH /ATServicesRest/v1.0/TimeEntries');
    expect(body(fetchMock)).toEqual({ id: 55, hoursWorked: 2.5, summaryNotes: 'fixed' });
  });

  test('rejects resource fields and other unknown keys before any network call', async () => {
    const fetchMock = mockFetchOk({ itemId: 55 });
    const { handler } = makeHandler();
    const result = await handler.callTool('autotask_update_time_entry', { id: 55, dateWorked: '2026-11-02', resourceID: 9, ticketID: 1 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/unknown parameters: resourceID, ticketID/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test('roleName resolves via the time entry resource', async () => {
    const { service, handler } = makeHandler();
    jest.spyOn(service, 'getTimeEntry').mockResolvedValue({ id: 55, resourceID: 12 } as any);
    const resolveSpy = jest.spyOn(service, 'resolveRoleForResource').mockResolvedValue(7);
    const updateSpy = jest.spyOn(service, 'updateTimeEntry').mockResolvedValue();
    await handler.callTool('autotask_update_time_entry', { id: 55, roleName: 'Help Desk' });
    expect(resolveSpy).toHaveBeenCalledWith(12, 'Help Desk');
    expect(updateSpy).toHaveBeenCalledWith(55, { roleID: 7 });
  });

  test('rejects an update with no fields besides id, without any network call', async () => {
    const fetchMock = mockFetchOk({});
    const { handler } = makeHandler();
    const result = await handler.callTool('autotask_update_time_entry', { id: 55 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/No fields to update/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('autotask_update_project_note', () => {
  test('PATCHes /Projects/{projectId}/Notes with id plus only the supplied fields', async () => {
    const fetchMock = mockFetchOk({ itemId: 9 });
    const { handler } = makeHandler();
    const result = await handler.callTool('autotask_update_project_note', { projectId: 321, noteId: 9, title: 'New title' });
    expect(result.isError).toBeFalsy();
    expect(route(fetchMock)).toBe('PATCH /ATServicesRest/v1.0/Projects/321/Notes');
    expect(body(fetchMock)).toEqual({ id: 9, title: 'New title' });
  });

  test('rejects an update with nothing to change, without any network call', async () => {
    const fetchMock = mockFetchOk({});
    const { handler } = makeHandler();
    const result = await handler.callTool('autotask_update_project_note', { projectId: 321, noteId: 9 });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toMatch(/No fields to update/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
