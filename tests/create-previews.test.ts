// Company, contact and configuration item previews, and the required-fields
// check on the existing ticket preview. Fictional ids and names only.

jest.mock('autotask-node', () => ({
  AutotaskClient: {
    create: jest.fn().mockRejectedValue(new Error('Mock: Cannot connect to Autotask API')),
  },
}));

import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from '../src/handlers/tool.definitions';
import { AutotaskToolHandler } from '../src/handlers/tool.handler';
import { AutotaskService } from '../src/services/autotask.service';
import {
  buildCompanyDraft,
  buildConfigurationItemDraft,
  buildContactDraft,
  buildTicketDraft,
  formatPreviewText,
} from '../src/handlers/confirm.builder';
import {
  COMPANY_ARG_KEYS,
  CONFIGURATION_ITEM_ARG_KEYS,
  CONTACT_ARG_KEYS,
  CREATE_TOOL_FOR_KIND,
  blockingProblems,
  buildConfirmPayload,
} from '../src/handlers/confirm-payload';
import { RequiredFieldsChecker } from '../src/utils/required-fields';
import type { FieldInfo } from '../src/services/picklist.cache';
import { Logger } from '../src/utils/logger';
import type { McpServerConfig } from '../src/types/mcp';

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

const f = (over: Partial<FieldInfo> & { name: string }): FieldInfo => ({
  dataType: 'string', isRequired: false, isReadOnly: false, isQueryable: true, isReference: false, isPickList: false, ...over,
});

const META: Record<string, FieldInfo[]> = {
  Companies: [
    f({ name: 'companyName', isRequired: true }),
    f({ name: 'companyType', isRequired: true, isPickList: true, picklistValues: [{ value: '1', label: 'Customer', isActive: true }] }),
    f({ name: 'phone', isRequired: true, label: 'Main Phone' }),
    f({ name: 'address1' }), f({ name: 'city' }), f({ name: 'state' }), f({ name: 'postalCode' }),
    f({ name: 'ownerResourceID' }), f({ name: 'isActive' }),
  ],
  Contacts: [
    f({ name: 'companyID', isRequired: true }), f({ name: 'firstName', isRequired: true }), f({ name: 'lastName', isRequired: true }),
    f({ name: 'emailAddress' }), f({ name: 'phone' }), f({ name: 'title' }),
  ],
  ConfigurationItems: [
    f({ name: 'companyID', isRequired: true }), f({ name: 'productID', isRequired: true }),
    f({ name: 'referenceTitle', isRequired: true }),
    f({ name: 'configurationItemType', isRequired: true, isPickList: true, picklistValues: [
      { value: '4', label: 'Firewall', isActive: true }, { value: '8', label: 'Retired', isActive: false },
    ] }),
    f({ name: 'isActive' }), f({ name: 'serialNumber' }), f({ name: 'referenceNumber' }), f({ name: 'installDate' }),
    f({ name: 'companyLocationID' }), f({ name: 'configurationItemCategoryID' }), f({ name: 'notes' }),
    f({ name: 'warrantyExpirationDate' }),
  ],
  Tickets: [
    f({ name: 'companyID', isRequired: true }), f({ name: 'title', isRequired: true }), f({ name: 'description', isRequired: true }),
    f({ name: 'queueID', isRequired: true, label: 'Queue' }),
  ],
};

const picklists = {
  getPicklistValues: jest.fn(async (entity: string, field: string) => {
    const v = META[entity]?.find((x) => x.name === field)?.picklistValues ?? [];
    return v.map((x) => ({ ...x }));
  }),
  getFields: jest.fn(async (entity: string) => META[entity] ?? []),
  getUdfDefinitions: jest.fn(async () => []),
};

function fakeService(overrides: Record<string, any> = {}) {
  const writes: string[] = [];
  const reads: Record<string, any> = {
    getCompany: jest.fn(async () => ({ companyName: 'Acme Test Co' })),
    getResource: jest.fn(async () => ({ firstName: 'Alex', lastName: 'Example' })),
    getProduct: jest.fn(async () => ({ name: 'Example Firewall X1' })),
    getCompanyLocation: jest.fn(async () => ({ name: 'Head Office' })),
    searchCompanies: jest.fn(async () => []),
    searchContacts: jest.fn(async () => []),
    searchConfigurationItems: jest.fn(async () => []),
    ...overrides,
  };
  const service = new Proxy(reads, {
    get(target, prop: string) {
      if (/^(create|update|delete)/.test(prop)) return () => { writes.push(prop); throw new Error(`preview must not call ${prop}`); };
      return target[prop];
    },
  }) as unknown as AutotaskService;
  return { service, reads, writes };
}

const checker = () => new RequiredFieldsChecker(async (e) => META[e] ?? [], logger);
const deps = (service: AutotaskService, withChecker = true) => ({
  service, picklists: picklists as any, logger, ...(withChecker && { requiredFields: checker() }),
});

describe('autotask_preview_company draft', () => {
  const ARGS = { companyName: 'Example Widgets Ltd', companyType: 1, phone: '555-0100', city: 'Testville' };

  it('resolves the type, shows rows and writes nothing', async () => {
    const { service, writes } = fakeService();
    const draft = await buildCompanyDraft({ ...ARGS, ownerResourceID: 12 }, deps(service));
    const rows = Object.fromEntries(draft._card.rows.map((r) => [r.label, r.value]));
    expect(rows).toMatchObject({ Name: 'Example Widgets Ltd', Type: 'Customer', Owner: 'Alex Example', Address: 'Testville' });
    expect(draft.errors).toEqual([]);
    expect(draft._card.createTool).toBe('autotask_create_company');
    expect(draft._card.fieldProblems).toBeUndefined();
    expect(writes).toEqual([]);
  });

  it('lists missing required fields at the top, by label and name, and says Confirm will fail', async () => {
    const { service } = fakeService();
    const draft = await buildCompanyDraft({ companyName: 'Example Widgets Ltd', companyType: 1 }, deps(service));
    expect(draft._card.fieldProblems).toEqual(['Missing required field: Main Phone (phone).']);
    expect(draft.errors).toContain('Missing required field: Main Phone (phone).');
    const text = formatPreviewText(draft);
    expect(text).toMatch(/CONFIRM WILL FAIL/);
    expect(text.indexOf('CONFIRM WILL FAIL')).toBeLessThan(text.indexOf('Name: Example Widgets Ltd'));
    expect(text).toMatch(/Main Phone \(phone\)/);
  });

  it('flags an invalid picklist value', async () => {
    const { service } = fakeService();
    const draft = await buildCompanyDraft({ ...ARGS, companyType: 77 }, deps(service));
    expect(draft._card.fieldProblems?.join(' ')).toMatch(/Company Type \(companyType\).*77.*not in the picklist/);
  });

  it('warns on an exact-name duplicate (case-insensitive), not on a partial match', async () => {
    const { service } = fakeService({
      searchCompanies: jest.fn(async () => [
        { id: 3001, companyName: 'example widgets ltd' },
        { id: 3002, companyName: 'Example Widgets Ltd Holdings' },
      ]),
    });
    const draft = await buildCompanyDraft({ ...ARGS }, deps(service));
    expect(draft.warnings.join(' ')).toMatch(/already exists \(company 3001\)/);
    expect(draft.warnings.join(' ')).not.toMatch(/3002/);
  });

  it('says so when the metadata cannot be read, and does not invent rules', async () => {
    const { service } = fakeService();
    const broken = new RequiredFieldsChecker(async () => { throw new Error('down'); }, logger);
    const draft = await buildCompanyDraft({ companyName: 'X', companyType: 1 }, { ...deps(service), requiredFields: broken });
    expect(draft.warnings.join(' ')).toMatch(/Could not check required fields/);
    expect(draft._card.fieldProblems).toBeUndefined();
    expect(draft.errors).toEqual([]);
  });

  it('with nothing supplied, still reports what is required', async () => {
    const { service } = fakeService();
    const draft = await buildCompanyDraft({}, deps(service));
    expect(draft._card.fieldProblems?.length).toBeGreaterThanOrEqual(3);
    expect(draft.errors.join(' ')).toMatch(/company name is required/i);
  });
});

describe('autotask_preview_contact draft', () => {
  const ARGS = { companyID: 900, firstName: 'Sam', lastName: 'Sample', emailAddress: 'Sam.Sample@example.com' };

  it('resolves the company and shows the contact', async () => {
    const { service } = fakeService();
    const draft = await buildContactDraft({ ...ARGS }, deps(service));
    const rows = Object.fromEntries(draft._card.rows.map((r) => [r.label, r.value]));
    expect(rows).toMatchObject({ Company: 'Acme Test Co', Name: 'Sam Sample', Email: 'Sam.Sample@example.com' });
    expect(draft.errors).toEqual([]);
  });

  it('warns on the same email within the company, and searches only that company', async () => {
    const searchContacts = jest.fn(async () => [{ id: 7001, emailAddress: 'sam.sample@EXAMPLE.com' }, { id: 7002, emailAddress: 'other@example.com' }]);
    const { service } = fakeService({ searchContacts });
    const draft = await buildContactDraft({ ...ARGS }, deps(service));
    expect(draft.warnings.join(' ')).toMatch(/already exists in this company \(contact 7001\)/);
    expect(searchContacts).toHaveBeenCalledWith(expect.objectContaining({ companyID: 900 }));
  });

  it('errors when the company is not found', async () => {
    const { service } = fakeService({ getCompany: jest.fn(async () => null) });
    const draft = await buildContactDraft({ ...ARGS }, deps(service));
    expect(draft.errors.join(' ')).toMatch(/Company 900 was not found/);
  });

  it('reports a missing last name', async () => {
    const { service } = fakeService();
    const { lastName: _l, ...rest } = ARGS;
    const draft = await buildContactDraft(rest, deps(service));
    expect(draft._card.fieldProblems).toEqual(['Missing required field: Last Name (lastName).']);
  });
});

describe('autotask_preview_configuration_item draft', () => {
  const ARGS = {
    companyID: 900, productID: 4400, referenceTitle: 'Office Firewall', configurationItemType: 4,
    serialNumber: 'SN-0001', companyLocationID: 55, allowDuplicateSerial: false,
  };

  it('resolves company, product, type and location; defaults isActive to true', async () => {
    const { service, writes } = fakeService();
    const draft = await buildConfigurationItemDraft({ ...ARGS }, deps(service));
    const rows = Object.fromEntries(draft._card.rows.map((r) => [r.label, r.value]));
    expect(rows).toMatchObject({
      Company: 'Acme Test Co', Product: 'Example Firewall X1', Type: 'Firewall (4)', Location: 'Head Office', Active: 'Yes',
    });
    expect(draft.args.isActive).toBe(true);
    expect(draft.errors).toEqual([]);
    expect(draft._card.createTool).toBe('autotask_create_configuration_item');
    expect(writes).toEqual([]);
  });

  it('does not report allowDuplicateSerial as an unknown field', async () => {
    const { service } = fakeService();
    const draft = await buildConfigurationItemDraft({ ...ARGS, allowDuplicateSerial: true }, deps(service));
    expect(draft.fieldCheck?.unknown).toEqual([]);
  });

  it('warns about a duplicate serial on an active item for the company', async () => {
    const searchConfigurationItems = jest.fn(async () => [{ id: 8001, serialNumber: 'sn-0001' }]);
    const { service } = fakeService({ searchConfigurationItems });
    const draft = await buildConfigurationItemDraft({ ...ARGS }, deps(service));
    expect(draft.warnings.join(' ')).toMatch(/configuration item 8001.*refused unless allowDuplicateSerial/);
    expect(searchConfigurationItems).toHaveBeenCalledWith(
      expect.objectContaining({ companyID: 900, serialNumber: 'SN-0001', isActive: true }),
    );
    const allowed = await buildConfigurationItemDraft({ ...ARGS, allowDuplicateSerial: true }, deps(service));
    expect(allowed.warnings.join(' ')).toMatch(/created anyway/);
  });

  it('tells the user a product is required and how to find it when productID is missing', async () => {
    const { service } = fakeService();
    const { productID: _p, ...rest } = ARGS;
    const draft = await buildConfigurationItemDraft(rest, deps(service));
    expect(draft._card.fieldProblems).toEqual(['Missing required field: Product ID (productID).']);
    expect(draft.errors.join(' ')).toMatch(/manufacturerProductName/);
  });

  it('flags an inactive type', async () => {
    const { service } = fakeService();
    const draft = await buildConfigurationItemDraft({ ...ARGS, configurationItemType: 8 }, deps(service));
    expect(draft._card.fieldProblems?.join(' ')).toMatch(/configurationItemType.*inactive/);
  });
});

describe('autotask_preview_ticket now runs the shared check', () => {
  // The picklist cache's own check (which throws) is not available here, so the
  // shared helper is what reports.
  const { getFields: _g, getUdfDefinitions: _u, ...picklistsNoMeta } = picklists;
  const ticketDeps = (service: AutotaskService, withChecker = true) => ({ ...deps(service, withChecker), picklists: picklistsNoMeta as any });

  it('the existing required-field error now names the field by label too', async () => {
    const { service } = fakeService();
    await expect(
      buildTicketDraft({ companyID: 900, title: 'T', description: 'D', dueDateTime: '2026-12-10T17:00:00Z' }, deps(service)),
    ).rejects.toThrow(/Missing required field "queueID" \(Queue\)/);
  });

  it('reports a missing required field with its label, and that Confirm will fail', async () => {
    const { service } = fakeService();
    const draft = await buildTicketDraft(
      { companyID: 900, title: 'Printer offline', description: 'Blank pages', dueDateTime: '2026-12-10T17:00:00Z' },
      ticketDeps(service),
    );
    expect(draft.errors.join(' ')).toMatch(/Missing required field: Queue \(queueID\)/);
    expect(draft._card.fieldProblems).toEqual(['Missing required field: Queue (queueID).']);
    expect(formatPreviewText(draft)).toMatch(/CONFIRM WILL FAIL[\s\S]*Queue \(queueID\)/);
  });

  it('keeps the existing output when nothing is missing', async () => {
    const { service } = fakeService();
    const draft = await buildTicketDraft(
      { companyID: 900, title: 'T', description: 'D', queueID: 30, dueDateTime: '2026-12-10T17:00:00Z' },
      ticketDeps(service),
    );
    expect(draft.errors).toEqual([]);
    expect(draft._card.fieldProblems).toBeUndefined();
    expect(formatPreviewText(draft)).not.toMatch(/CONFIRM WILL FAIL/);
  });

  it('is unchanged when no checker is supplied', async () => {
    const { service } = fakeService();
    const draft = await buildTicketDraft(
      { companyID: 900, title: 'T', description: 'D', dueDateTime: '2026-12-10T17:00:00Z' },
      ticketDeps(service, false),
    );
    expect(draft.fieldCheck).toBeUndefined();
  });
});

describe('registration and contract', () => {
  const NEW = ['autotask_preview_company', 'autotask_preview_contact', 'autotask_preview_configuration_item'];

  it.each(NEW)('%s is defined read-only with the confirm card', (name) => {
    const def = TOOL_DEFINITIONS.find((t) => t.name === name);
    expect(def).toBeDefined();
    expect(def?.annotations?.readOnlyHint).toBe(true);
    expect(def?._meta?.['ui/resourceUri']).toBe('ui://autotask/confirm-card.html');
  });

  it.each([
    ['autotask_preview_company', 'autotask_create_company', 'companies'],
    ['autotask_preview_contact', 'autotask_create_contact', 'contacts'],
    ['autotask_preview_configuration_item', 'autotask_create_configuration_item', 'configuration_items'],
  ])('%s takes the create tool arguments and sits in %s', (preview, create, category) => {
    const p = TOOL_DEFINITIONS.find((t) => t.name === preview)!;
    const c = TOOL_DEFINITIONS.find((t) => t.name === create)!;
    expect(p.inputSchema.properties).toEqual(c.inputSchema.properties);
    expect(TOOL_CATEGORIES[category]!.tools).toEqual(expect.arrayContaining([preview, create]));
  });

  it('the confirm payload keys match the create tools\' schemas', () => {
    const keys = (n: string) => Object.keys(TOOL_DEFINITIONS.find((t) => t.name === n)!.inputSchema.properties).sort();
    expect([...COMPANY_ARG_KEYS].sort()).toEqual(keys('autotask_create_company'));
    expect([...CONTACT_ARG_KEYS].sort()).toEqual(keys('autotask_create_contact'));
    expect([...CONFIGURATION_ITEM_ARG_KEYS].sort()).toEqual(keys('autotask_create_configuration_item'));
    expect(CREATE_TOOL_FOR_KIND.configurationItem).toBe('autotask_create_configuration_item');
  });

  it('a read-only kind confirms with only its own keys', () => {
    const payload = buildConfirmPayload('contact', { ...{ companyID: 9, firstName: 'A', lastName: 'B' }, stray: 1 });
    expect(payload).toEqual({ companyID: 9, firstName: 'A', lastName: 'B' });
    expect(blockingProblems('contact', {})).toHaveLength(3);
  });

  it('create and update configuration item are annotated not read-only and not destructive', () => {
    for (const name of ['autotask_create_configuration_item', 'autotask_update_configuration_item']) {
      const a = TOOL_DEFINITIONS.find((t) => t.name === name)?.annotations;
      expect(a?.readOnlyHint).toBe(false);
      expect(a?.destructiveHint).toBe(false);
    }
  });
});

describe('previews through the tool handler', () => {
  afterEach(() => jest.restoreAllMocks());

  it('returns the card in _meta and a text that leads with the failure', async () => {
    const service = new AutotaskService(config, logger);
    jest.spyOn(service as any, 'ensureClient').mockRejectedValue(new Error('no network in tests'));
    jest.spyOn(service, 'getFieldInfo').mockImplementation(async (e: string) => META[e] ?? []);
    jest.spyOn(service, 'getCompany').mockResolvedValue({ companyName: 'Acme Test Co' } as any);
    jest.spyOn(service, 'searchContacts').mockResolvedValue([]);
    const handler = new AutotaskToolHandler(service, logger);
    const result = await handler.callTool('autotask_preview_contact', { companyID: 900, firstName: 'Sam' });
    expect(result.isError).toBeFalsy();
    const card = (result._meta as any)['itsl/card'];
    expect(card.kind).toBe('contact');
    expect(card.fieldProblems).toEqual(['Missing required field: Last Name (lastName).']);
    expect(result.content[0]!.text).toMatch(/CONFIRM WILL FAIL/);
  });
});

describe('preview cards show every supplied argument', () => {
  // Arguments that are switches for the tool, not values written to Autotask.
  const EXCLUDED = new Set(['allowDuplicateSerial']);

  const FULL = {
    company: {
      companyName: 'Example Widgets Ltd', companyType: 1, phone: '555-0100', address1: '1 Test St', city: 'Testville',
      state: 'TS', postalCode: '0000', ownerResourceID: 12, isActive: true,
    },
    contact: {
      companyID: 900, firstName: 'Sam', lastName: 'Sample', emailAddress: 'sam@example.com', phone: '555-0101', title: 'Tester',
    },
    configurationItem: {
      companyID: 900, productID: 4400, referenceTitle: 'Office Firewall', configurationItemType: 4, isActive: true,
      serialNumber: 'SN-0001', referenceNumber: 'REF-1', installDate: '2026-01-02', companyLocationID: 55,
      configurationItemCategoryID: 7, notes: 'Rack 2', warrantyExpirationDate: '2029-01-02', allowDuplicateSerial: true,
    },
  } as const;

  const cases: Array<[string, readonly string[], Record<string, unknown>, (s: AutotaskService) => Promise<any>]> = [
    ['company', COMPANY_ARG_KEYS, FULL.company, (s) => buildCompanyDraft({ ...FULL.company }, deps(s))],
    ['contact', CONTACT_ARG_KEYS, FULL.contact, (s) => buildContactDraft({ ...FULL.contact }, deps(s))],
    ['configuration item', CONFIGURATION_ITEM_ARG_KEYS, FULL.configurationItem, (s) => buildConfigurationItemDraft({ ...FULL.configurationItem }, deps(s))],
  ];

  it.each(cases)('%s: the test supplies every argument the create tool accepts', (_n, keys, full) => {
    expect(Object.keys(full).sort()).toEqual([...keys].sort());
  });

  it.each(cases)('%s: every supplied argument is in some row\'s keys', async (_n, _keys, full, build) => {
    const { service } = fakeService();
    const draft = await build(service);
    const shown = new Set(draft._card.rows.flatMap((r: { keys: string[] }) => r.keys));
    const missing = Object.keys(full).filter((k) => !EXCLUDED.has(k) && !shown.has(k));
    expect(missing).toEqual([]);
  });

  it('configuration item: omits rows for fields not supplied', async () => {
    const { service } = fakeService();
    const draft = await buildConfigurationItemDraft(
      { companyID: 900, productID: 4400, referenceTitle: 'Office Firewall', configurationItemType: 4 }, deps(service));
    const labels = draft._card.rows.map((r) => r.label);
    expect(labels).toEqual(['Company', 'Product', 'Reference title', 'Type', 'Active']);
  });

  it('configuration item: shows the extra fields and falls back to #id for an unknown category or type', async () => {
    const { service } = fakeService();
    const draft = await buildConfigurationItemDraft({ ...FULL.configurationItem, configurationItemType: 999 }, deps(service));
    const rows = Object.fromEntries(draft._card.rows.map((r) => [r.label, r.value]));
    expect(rows).toMatchObject({
      'Serial number': 'SN-0001', 'Reference number': 'REF-1', 'Install date': '2026-01-02',
      'Warranty expires': '2029-01-02', Notes: 'Rack 2', Location: 'Head Office', Category: '#7', Type: '#999',
    });
  });
});
