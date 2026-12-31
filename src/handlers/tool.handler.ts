import { Server } from "@modelcontextprotocol/server";

// Autotask Tool Handler
// Handles MCP tool calls for Autotask operations (search, create, update)
import { AutotaskService, isTicketNumber } from '../services/autotask.service.js';
import { AutotaskAcceptedWithoutIdError, AutotaskRateLimitError, AutotaskUnknownOutcomeError } from '../services/autotask-http.js';
import { PicklistCache, PicklistValue } from '../services/picklist.cache.js';
import { Logger } from '../utils/logger.js';
import { formatCompactResponse, detectEntityType, COMPACT_SEARCH_TOOLS } from '../utils/response.formatter.js';
import { MappingService } from '../utils/mapping.service.js';
import { mapWithConcurrency } from '../utils/concurrency.js';
import { TOOL_DEFINITIONS, TOOL_CATEGORIES } from './tool.definitions.js';
import { buildCardMeta, buildTicketCard, resolveWebBase, fetchRecentTicketNotes, withCardModelNote, type RecentTicketNotes, type TicketCard } from './card.builder.js';
import { assertEntityValid } from './entity-validation.js';
import {
  assertMilestoneStatus, createMilestoneGuarded, updateMilestoneGuarded, NotConfirmedError,
  MILESTONE_CREATE_FIELDS, MILESTONE_UPDATE_FIELDS,
} from './contract-milestone.js';
import {
  buildCompanyDraft,
  buildConfigurationItemDraft,
  buildContactDraft,
  buildTicketDraft,
  buildTimeEntryDraft,
  formatPreviewText,
  type ConfirmDraft,
} from './confirm.builder.js';
import { RequiredFieldsChecker, describeFieldCheck } from '../utils/required-fields.js';
import { vendorStatus } from '../utils/vendor-error.js';
import { buildTicketSearchParams } from './intent-router.js';
import { markUntrustedContent } from '../utils/untrusted-content.js';
import { CONFIGURATION_ITEM_ARG_KEYS, PREVIEW_TOOL_FOR_KIND, RECORD_KINDS, normaliseDateTime, serviceCallCreatePayload, ticketChargeCreatePayload } from './confirm-payload.js';
import { buildRecordDraft } from './record-previews.js';
import { rawContactWriteRefusal, updateContactGuarded } from './contact-update.js';
import { correctIdCase, validateToolArguments } from '../utils/arg-validation.js';

// Deprecated arguments that a handler rejects with its own, more helpful
// message (see the guards in autotask_create_time_entry and
// autotask_search_time_entries). Argument validation must let them through so
// that message is still the one the caller sees.
const TOLERATED_DEPRECATED_ARGS: Record<string, readonly string[]> = {
  autotask_create_time_entry: ['projectID'],
  autotask_search_time_entries: ['projectId'],
};

// Undocumented argument spellings that handlers have always read. Kept working
// so strict validation does not break existing callers.
const TOLERATED_UNDOCUMENTED_ARGS: Record<string, readonly string[]> = {
  autotask_create_time_entry: ['internalBillingCodeID'],
};
const ARG_ALIASES: Record<string, Record<string, string>> = {
  autotask_get_field_info: { entity: 'entityType', field: 'fieldName' },
  autotask_update_opportunity: { ownerResourceId: 'ownerResourceID', contactId: 'contactID' },
  autotask_create_expense_report: { weekEnding: 'weekEndingDate' },
};
// Required parameters whose handler gives a better error than the generic one
// (e.g. a pointer to autotask_get_field_info for picklist values).
const HANDLER_CHECKED_REQUIRED: Record<string, readonly string[]> = {
  autotask_create_ticket_note: ['noteType', 'publish'],
  // A missing productID gets a message that says how to find one.
  autotask_create_configuration_item: ['productID'],
};

// Default concurrency for company/resource name enrichment. Autotask allows
// only a handful of concurrent API threads per integration, so enrichment is
// fanned out in small batches rather than all at once (see enhanceItems).
const DEFAULT_ENHANCE_CONCURRENCY = 3;

function resolveEnhanceConcurrency(raw: string | undefined): number {
  const parsed = parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : DEFAULT_ENHANCE_CONCURRENCY;
}

// WYREAI-372: tool schemas mixed companyID/companyId/CompanyID across the
// fleet; schemas now advertise the single canonical `companyID` only, but
// existing callers on the old casings must keep working. Accept any of the
// three on input and normalize to `companyID` (mirrored back onto the other
// two keys so any handler code still reading the old names also sees the
// value) before the args object reaches a handler. Explicitly preserves
// `0` — WYRE Technology's own Autotask company id is 0, and a value check
// here (rather than a `||`/truthy merge) is exactly the class of bug
// WYREAI-373 is about.
// Upper bound on the optional company picklist-label lookup in
// autotask_get_company, so a stalled field-info request never holds back the
// already-fetched company record.
const COMPANY_LABEL_DEADLINE_MS = 5000;

function normalizeCompanyIdAlias(args: Record<string, any>): Record<string, any> {
  const provided = [args.companyID, args.companyId, args.CompanyID].find(v => v !== undefined);
  if (provided === undefined) return args;
  return { ...args, companyID: provided, companyId: provided, CompanyID: provided };
}

// Fields accepted by autotask_create_ticket / autotask_update_ticket.
// Keep this list in sync with the tool definitions in tool.definitions.ts.
const TICKET_WRITABLE_FIELDS = [
  'companyID',
  'title',
  'description',
  'status',
  'priority',
  'assignedResourceID',
  'assignedResourceRoleID',
  'contactID',
  'queueID',
  'dueDateTime',
  'ticketCategory',
  'ticketType',
  'issueType',
  'subIssueType',
  'source',
  'billingCodeID',
  'serviceLevelAgreementID',
  'estimatedHours',
  'projectID',
  'ticketAdditionalContacts',
  'resolution',
  'userDefinedFields',
  'companyLocationID',
  'configurationItemID',
  'contractID',
  'contractServiceID'
] as const;

// Fields accepted by autotask_update_opportunity, in Autotask's own casing.
// Keep this list in sync with the tool definition in tool.definitions.ts.
const OPPORTUNITY_WRITABLE_FIELDS = [
  'title',
  'description',
  'status',
  'stage',
  'probability',
  'projectedCloseDate',
  'ownerResourceID',
  'contactID',
  'opportunityCategoryID',
  'nextStep',
  'winReason',
  'winReasonDetail',
  'lossReason',
  'lossReasonDetail',
  'useQuoteTotals',
  'amount',
  'cost',
  'onetimeRevenue',
  'onetimeCost',
  'monthlyRevenue',
  'monthlyCost',
  'quarterlyRevenue',
  'quarterlyCost',
  'semiannualRevenue',
  'semiannualCost',
  'yearlyRevenue',
  'yearlyCost',
  'totalAmountMonths',
  'userDefinedFields'
] as const;

function buildTicketPayload(args: Record<string, any>): Record<string, any> {
  const payload: Record<string, any> = {};
  for (const field of TICKET_WRITABLE_FIELDS) {
    if (args[field] !== undefined) {
      payload[field] = args[field];
    }
  }
  return payload;
}

export interface McpTool {
  name: string;
  description: string;
  inputSchema: {
    // Literal 'object' (not string): the v2 SDK's tools/list result type
    // requires the JSON Schema type discriminant as a literal.
    type: 'object';
    properties: Record<string, any>;
    required?: string[];
    additionalProperties?: boolean;
  };
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  /** MCP Apps (SEP-1865) metadata, e.g. `ui/resourceUri` linking a ui:// card. */
  _meta?: Record<string, unknown>;
}

export interface McpToolResult {
  content: Array<{
    type: 'text';
    text: string;
  }>;
  /**
   * Result-level `_meta`: card data for the ui:// iframe under `itsl/card`, and
   * numeric record ids under `itsl/record` (for audit). Deliberately NOT
   * structuredContent, which some hosts show the model instead of `content`,
   * bypassing the untrusted-content wrapper.
   */
  _meta?: Record<string, unknown>;
  isError?: boolean;
}

/** Run a read that may fail; a failure gives null rather than throwing. */
async function safelyRead<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}

/** Read-only previews that return a confirmation-card draft. */
const PREVIEW_TOOLS = new Set([
  'autotask_preview_ticket',
  'autotask_preview_time_entry',
  'autotask_preview_company',
  'autotask_preview_contact',
  'autotask_preview_configuration_item',
  'autotask_preview_opportunity',
  'autotask_preview_quote',
  'autotask_preview_quote_item',
  'autotask_preview_project',
  'autotask_preview_phase',
  'autotask_preview_task',
  'autotask_preview_contract',
  'autotask_preview_contract_service',
  'autotask_preview_service_call',
  'autotask_preview_expense_report',
  'autotask_preview_expense_item',
  'autotask_preview_ticket_charge',
]);

/** The four always-listed discovery/dispatch tools; never returned by keyword search or category listings. */
const META_TOOL_NAMES = new Set([
  'autotask_list_categories',
  'autotask_list_category_tools',
  'autotask_execute_tool',
  'autotask_router'
]);

/**
 * Tools a card calls (app.callServerTool) that have no card of their own: the
 * confirm card's create tools. Hosts only route a card's call to a tool they
 * saw in tools/list (Copilot answers "Unknown tool" otherwise), so lazy mode
 * lists these too, marked app-only so a host that honours visibility keeps
 * them out of the model's tool list. Keep in sync with CREATE_TOOL_FOR_KIND.
 */
const CARD_CALLED_TOOLS = new Set([
  'autotask_create_ticket',
  'autotask_create_time_entry',
  'autotask_create_company',
  'autotask_create_contact',
  'autotask_create_configuration_item',
  'autotask_create_opportunity',
  'autotask_create_quote',
  'autotask_create_quote_item',
  'autotask_create_project',
  'autotask_create_phase',
  'autotask_create_task',
  'autotask_create_contract',
  'autotask_create_contract_service',
  'autotask_create_service_call',
  'autotask_create_expense_report',
  'autotask_create_expense_item',
  'autotask_create_ticket_charge',
]);

/** The fields autotask_update_configuration_item may change. Everything else is refused. */
export const CONFIGURATION_ITEM_UPDATABLE_FIELDS: readonly string[] = [
  'referenceTitle', 'serialNumber', 'referenceNumber', 'isActive', 'installDate', 'companyLocationID',
  'configurationItemCategoryID', 'notes', 'warrantyExpirationDate', 'productID',
  'contractID', 'serviceID', 'contractServiceID', 'serviceBundleID', 'contractServiceBundleID', 'contactID',
  'configurationItemType',
];

/** The fields autotask_update_task may change. */
const TASK_UPDATABLE_FIELDS = [
  'title', 'description', 'status', 'assignedResourceID', 'assignedResourceRoleID', 'departmentID', 'billingCodeID',
  'isTaskBillable', 'phaseID', 'estimatedHours', 'startDateTime', 'endDateTime',
] as const;

/** The fields autotask_create_service and autotask_update_service send. */
const SERVICE_FIELDS = [
  'name', 'description', 'sku', 'billingCodeID', 'periodType', 'unitPrice', 'unitCost', 'markupRate',
  'invoiceDescription', 'isActive',
] as const;

/** The named arguments that were given, and no others. */
function pickGiven(args: Record<string, any>, keys: readonly string[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const key of keys) if (args[key] !== undefined) out[key] = args[key];
  return out;
}

/** An update must change something. */
function assertHasChanges(payload: Record<string, any>, keys: readonly string[]): void {
  if (Object.keys(payload).length === 0) {
    throw new Error(`No fields to update. Provide at least one of ${keys.join(', ')}.`);
  }
}

/** A copy of a tool definition marked callable by the card only (MCP Apps `visibility: ["app"]`). */
function asAppOnly(tool: McpTool): McpTool {
  const meta = (tool._meta ?? {}) as Record<string, unknown>;
  const ui = (meta.ui && typeof meta.ui === 'object' ? meta.ui : {}) as Record<string, unknown>;
  return { ...tool, _meta: { ...meta, ui: { ...ui, visibility: ['app'] } } } as McpTool;
}

/** True when a tool links an MCP Apps (SEP-1865) ui:// card in its _meta. */
export function hasUiResource(tool: { _meta?: Record<string, unknown> }): boolean {
  const uri = tool._meta?.['ui/resourceUri'];
  return typeof uri === 'string' && uri.startsWith('ui://');
}

const SEARCH_NAME_WEIGHT = 5;
const SEARCH_DESCRIPTION_WEIGHT = 1;
const SEARCH_DEFAULT_LIMIT = 10;
const SEARCH_MAX_LIMIT = 25;

function tokenizeQuery(query: string): string[] {
  return query.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/** Simple tokenised relevance score: a token found in the tool name outweighs one only found in the description. */
function scoreToolMatch(tool: McpTool, queryTokens: string[]): number {
  const name = tool.name.toLowerCase();
  const description = (tool.description || '').toLowerCase();
  let score = 0;
  for (const token of queryTokens) {
    if (name.includes(token)) score += SEARCH_NAME_WEIGHT;
    if (description.includes(token)) score += SEARCH_DESCRIPTION_WEIGHT;
  }
  return score;
}

function categoryForTool(toolName: string): string | undefined {
  for (const [categoryName, category] of Object.entries(TOOL_CATEGORIES)) {
    if (category.tools.includes(toolName)) return categoryName;
  }
  return undefined;
}

export class AutotaskToolHandler {
  protected autotaskService: AutotaskService;
  protected logger: Logger;
  protected picklistCache: PicklistCache;
  protected requiredFields: RequiredFieldsChecker;
  protected mcpServer: Server | null = null;
  private mappingService: MappingService | null = null;
  private lazyLoading: boolean;
  private enhanceConcurrency: number;

  constructor(autotaskService: AutotaskService, logger: Logger, lazyLoading = false) {
    this.autotaskService = autotaskService;
    this.logger = logger;
    this.lazyLoading = lazyLoading;
    this.enhanceConcurrency = resolveEnhanceConcurrency(process.env.AUTOTASK_ENHANCE_CONCURRENCY);
    this.picklistCache = new PicklistCache(
      logger,
      (entityType, opts) => this.autotaskService.getFieldInfo(entityType, opts),
      (entityType) => this.autotaskService.getUdfDefinitions(entityType)
    );
    this.requiredFields = new RequiredFieldsChecker(
      // Reads through the picklist cache so each entity's field info is fetched once.
      (entityType) => this.picklistCache.getFields(entityType),
      logger,
    );
  }

  private async getMappingService(): Promise<MappingService> {
    if (!this.mappingService) {
      // Per-toolHandler MappingService instance. In gateway mode this
      // toolHandler is created per-request (see McpServer.buildPerRequestHandlers),
      // so each tenant gets a MappingService bound to its own AutotaskService —
      // company/resource caches cannot leak across tenants. The tenantKey
      // lets same-tenant instances share warmed cache DATA across requests
      // (keyed by credential, so isolation still holds) — without it, every
      // request re-walked the tenant's full company list, stalling responses
      // past the gateway timeout on large tenants.
      this.mappingService = await MappingService.create(this.autotaskService, this.logger, {
        lazyLoading: this.lazyLoading,
        tenantKey: this.autotaskService.getTenantKey() ?? undefined,
      });
    }
    return this.mappingService;
  }

  /**
   * Enhance items by inlining company/resource names from IDs
   */
  private async enhanceItems(items: any[]): Promise<any[]> {
    try {
      const mappingService = await this.getMappingService();
      // New request scope: direct lookups are memoised for this enrichment
      // only, never across requests.
      mappingService.resetRequestScope();
      // Resolve each DISTINCT id once up front (memoised + limited to 2 in
      // flight inside MappingService); the per-record pass below then just
      // awaits those results instead of fanning out one API call per row.
      const companyIds = new Set<number>();
      const resourceIds = new Set<number>();
      for (const item of items) {
        if (typeof item.companyID === 'number') companyIds.add(item.companyID);
        if (typeof item.assignedResourceID === 'number') resourceIds.add(item.assignedResourceID);
        if (typeof item.projectLeadResourceID === 'number') resourceIds.add(item.projectLeadResourceID);
      }
      await mapWithConcurrency(
        [
          ...[...companyIds].map((id) => () => mappingService.getCompanyName(id)),
          ...[...resourceIds].map((id) => () => mappingService.getResourceName(id)),
        ],
        this.enhanceConcurrency,
        (lookup) => lookup()
      );
      // Bound the fan-out: one item may trigger up to a few Autotask API
      // calls (company + resource names), and Autotask 429s past its
      // concurrent-thread limit. mapWithConcurrency keeps us under it so
      // every row's names resolve instead of most of them being dropped.
      const enhanced = await mapWithConcurrency(
        items,
        this.enhanceConcurrency,
        async (item) => {
          const result = { ...item };
          if (item.companyID != null && typeof item.companyID === 'number') {
            try {
              const name = await mappingService.getCompanyName(item.companyID);
              if (name) result.company = name;
            } catch { /* skip */ }
          }
          if (item.assignedResourceID != null && typeof item.assignedResourceID === 'number') {
            try {
              const name = await mappingService.getResourceName(item.assignedResourceID);
              if (name) result.assignedTo = name;
            } catch { /* skip */ }
          }
          if (item.projectLeadResourceID != null && typeof item.projectLeadResourceID === 'number') {
            try {
              const name = await mappingService.getResourceName(item.projectLeadResourceID);
              if (name) result.lead = name;
            } catch { /* skip */ }
          }
          return result;
        }
      );
      return enhanced
        .filter((r): r is PromiseFulfilledResult<any> => r.status === 'fulfilled')
        .map(r => r.value);
    } catch (error) {
      this.logger.debug('Enhancement failed, returning original items:', error);
      return items;
    }
  }

  /**
   * Best-effort picklist labels for a Companies record. Uses the cached field
   * info directly (not getPicklistValues) so inactive values still label an
   * existing record. Never throws and never waits longer than
   * COMPANY_LABEL_DEADLINE_MS: on failure or timeout the caller gets no labels
   * and still returns the raw record.
   */
  private async resolveCompanyPicklistLabels(company: Record<string, any>): Promise<Record<string, string>> {
    const labels: Record<string, string> = {};
    let timer: NodeJS.Timeout | undefined;
    const controller = new AbortController();
    try {
      const lookup = this.picklistCache.getFields('Companies', { signal: controller.signal });
      lookup.catch(() => undefined); // the abort rejection after the deadline must not go unhandled
      const fields = await Promise.race([
        lookup,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            // Cancel the HTTP request so it frees its tenant concurrency slot.
            controller.abort();
            resolve(null);
          }, COMPANY_LABEL_DEADLINE_MS);
          timer.unref?.();
        }),
      ]);
      if (fields === null) {
        this.logger.debug(`Company picklist label lookup exceeded ${COMPANY_LABEL_DEADLINE_MS}ms; returning the record without labels`);
        return labels;
      }
      if (!fields || fields.length === 0) {
        // PicklistCache turns a vendor failure into [] and caches it forever;
        // drop that so the next call retries instead of never labelling again.
        this.picklistCache.clearCache('Companies');
        return labels;
      }
      for (const field of fields) {
        if (!field?.isPickList || !field.name) continue;
        const value = company[field.name];
        if (value === undefined || value === null) continue;
        const match = field.picklistValues?.find(v => String(v.value) === String(value));
        if (match?.label) labels[field.name] = match.label;
      }
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      const detail = error instanceof Error ? error.message : String(error);
      // Best-effort enrichment: warn (with HTTP status when known) and still
      // return the raw record; never surface this as an isError result.
      this.logger.warn(
        `Company picklist label lookup failed${status !== undefined ? ` (HTTP ${status})` : ''}: ${detail}`
      );
    } finally {
      if (timer) clearTimeout(timer);
    }
    return labels;
  }

  /**
   * Best-effort lookup of a ticket's linked configuration item, reduced to the
   * fields that identify it. Returns null (never throws) on any failure.
   */
  private async resolveLinkedConfigurationItem(id: number): Promise<Record<string, unknown> | null> {
    try {
      const ci = await this.autotaskService.getConfigurationItem(id);
      if (!ci) return null;
      const linked: Record<string, unknown> = { id };
      for (const field of LINKED_CI_FIELDS) {
        if (ci[field] !== undefined && ci[field] !== null && ci[field] !== '') linked[field] = ci[field];
      }
      return linked;
    } catch (error) {
      // Nonfatal: the ticket still returns, with the CI shown by ID only.
      const status = vendorStatus(error);
      this.logger.warn(
        `Linked configuration item ${id} lookup failed${status !== undefined ? ` (HTTP ${status})` : ''}; returning the ticket with the CI ID only`,
      );
      return null;
    }
  }

  /**
   * Best-effort lookup of a ticket's contact, reduced to name/email/phone.
   * Returns null (never throws) on any failure.
   */
  private async resolveTicketContact(id: number): Promise<Record<string, unknown> | null> {
    try {
      const c = await this.autotaskService.getContact(id);
      if (!c) return null;
      const contact: Record<string, unknown> = { id };
      const name = [c.firstName, c.lastName].filter(Boolean).join(' ').trim();
      if (name) contact.name = name;
      if (c.emailAddress) contact.emailAddress = c.emailAddress;
      if (c.phone) contact.phone = c.phone;
      return contact;
    } catch (error) {
      const status = vendorStatus(error);
      this.logger.warn(
        `Ticket contact ${id} lookup failed${status !== undefined ? ` (HTTP ${status})` : ''}; returning the ticket with the contact ID only`,
      );
      return null;
    }
  }

  /**
   * Set the MCP server reference for elicitation support
   */
  setServer(server: Server): void {
    this.mcpServer = server;
  }

  /**
   * Elicit user input for a selection from picklist values.
   * Falls back to returning null if elicitation is not supported by the client.
   */
  protected async elicitSelection(
    message: string,
    fieldName: string,
    options: PicklistValue[]
  ): Promise<string | null> {
    if (!this.mcpServer) return null;

    try {
      const result = await this.mcpServer.elicitInput({
        message,
        requestedSchema: {
          type: 'object' as const,
          properties: {
            [fieldName]: {
              type: 'string' as const,
              title: fieldName,
              description: `Select a ${fieldName}`,
              enum: options.map(o => o.value),
              enumNames: options.map(o => o.label),
            }
          },
          required: [fieldName],
        }
      });

      if (result.action === 'accept' && result.content) {
        return result.content[fieldName] as string;
      }
      return null;
    } catch (error) {
      // Client likely doesn't support elicitation — not an error
      this.logger.debug(`Elicitation not available: ${error instanceof Error ? error.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Elicit a date range filter when no filters are provided for ticket search.
   * Returns date filter params or null if elicitation is not available/dismissed.
   * Times out after 5 seconds to avoid blocking in non-interactive environments.
   */
  protected async elicitDateRange(): Promise<Record<string, string> | null> {
    if (!this.mcpServer) return null;

    try {
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('elicitation timeout')), 5000)
      );
      const result = await Promise.race([this.mcpServer.elicitInput({
        message: 'No filters specified. What date range would you like to search?',
        requestedSchema: {
          type: 'object' as const,
          properties: {
            dateRange: {
              type: 'string' as const,
              title: 'Date Range',
              description: 'How far back to search',
              enum: ['today', 'past_week', 'past_month', 'past_quarter', 'all'],
              enumNames: ['Today', 'Past Week', 'Past Month', 'Past Quarter', 'All Time'],
            }
          },
          required: ['dateRange'],
        }
      }), timeoutPromise]);

      if (result.action === 'accept' && result.content) {
        const range = result.content.dateRange as string;
        const now = new Date();
        let createdAfter: string | undefined;

        switch (range) {
          case 'today':
            createdAfter = now.toISOString().split('T')[0];
            break;
          case 'past_week':
            now.setDate(now.getDate() - 7);
            createdAfter = now.toISOString().split('T')[0];
            break;
          case 'past_month':
            now.setMonth(now.getMonth() - 1);
            createdAfter = now.toISOString().split('T')[0];
            break;
          case 'past_quarter':
            now.setMonth(now.getMonth() - 3);
            createdAfter = now.toISOString().split('T')[0];
            break;
          case 'all':
          default:
            return null; // No date filter
        }

        if (createdAfter) {
          return { createdAfter };
        }
      }
      return null;
    } catch (error) {
      this.logger.debug(`Date range elicitation not available: ${error instanceof Error ? error.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Elicit a company name and resolve it to a companyId.
   * Returns the selected companyId or null if elicitation is unavailable/dismissed.
   */
  protected async elicitCompanyId(): Promise<number | null> {
    if (!this.mcpServer) return null;

    try {
      // First, ask for the company name
      const nameResult = await this.mcpServer.elicitInput({
        message: 'No company specified. What company is this quote for?',
        requestedSchema: {
          type: 'object' as const,
          properties: {
            companyName: {
              type: 'string' as const,
              title: 'Company Name',
              description: 'Enter the company name to search for',
            }
          },
          required: ['companyName'],
        }
      });

      if (nameResult.action !== 'accept' || !nameResult.content?.companyName) {
        return null;
      }

      const searchTerm = nameResult.content.companyName as string;
      const companies = await this.autotaskService.searchCompanies({ searchTerm });

      if (companies.length === 0) {
        this.logger.debug(`No companies found matching "${searchTerm}"`);
        return null;
      }

      // WYREAI-373: a truthy check here would treat WYRE Technology's own
      // company id (0) as "no unique match found" and fall through to the
      // multi-result picker even though there's exactly one match.
      if (companies.length === 1 && companies[0].id != null) {
        return companies[0].id;
      }

      // Multiple results — let user pick
      const options: PicklistValue[] = companies
        .filter(c => c.id != null)
        .map(c => ({
          value: String(c.id),
          label: c.companyName || `Company #${c.id}`,
        }));

      const selected = await this.elicitSelection(
        `Found ${companies.length} companies matching "${searchTerm}". Which one?`,
        'companyId',
        options
      );

      return selected ? Number(selected) : null;
    } catch (error) {
      this.logger.debug(`Company elicitation not available: ${error instanceof Error ? error.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Elicit a service or product selection when creating a quote item without explicit IDs.
   * Searches both services and products by name, presents a combined list.
   * Returns { serviceID, productID } or null.
   */
  protected async elicitItemSelection(
    name: string
  ): Promise<{ serviceID?: number; productID?: number } | null> {
    if (!this.mcpServer) return null;

    try {
      const [services, products] = await Promise.all([
        this.autotaskService.searchServices({ searchTerm: name, isActive: true }),
        this.autotaskService.searchProducts({ searchTerm: name, isActive: true }),
      ]);

      const options: PicklistValue[] = [];

      for (const svc of services) {
        if (svc.id == null) continue;
        const price = svc.unitPrice != null ? ` ($${svc.unitPrice.toFixed(2)})` : '';
        options.push({
          value: `service:${svc.id}`,
          label: `Service: ${svc.name || `#${svc.id}`}${price}`,
        });
      }

      for (const prod of products) {
        if (prod.id == null) continue;
        const price = prod.unitPrice != null ? ` ($${prod.unitPrice.toFixed(2)})` : '';
        options.push({
          value: `product:${prod.id}`,
          label: `Product: ${prod.name || `#${prod.id}`}${price}`,
        });
      }

      if (options.length === 0) return null;

      const selected = await this.elicitSelection(
        `Found ${options.length} services/products matching "${name}". Which one should be used for this quote item?`,
        'itemSelection',
        options
      );

      if (!selected) return null;

      const [type, idStr] = selected.split(':');
      const id = Number(idStr);
      if (type === 'service') return { serviceID: id };
      if (type === 'product') return { productID: id };
      return null;
    } catch (error) {
      this.logger.debug(`Item elicitation not available: ${error instanceof Error ? error.message : 'unknown'}`);
      return null;
    }
  }

  /**
   * Route a natural-language intent to the best matching tool with pre-filled parameters.
   */
  private async routeIntent(rawIntent: string): Promise<{
    suggestedTool: string;
    suggestedParams: Record<string, any>;
    description: string;
    requiredParams: string[];
  }> {
    // Extract quoted strings from original (preserves case) before lowercasing
    const quotedStrings = rawIntent.match(/["']([^"']+)["']/g)?.map(s => s.slice(1, -1)) || [];
    const intent = rawIntent.toLowerCase();

    // Extract potential IDs from the intent
    const numbers = intent.match(/\b\d+\b/g)?.map(Number) || [];

    // Extract hours pattern (e.g., "2 hours", "1.5 hrs")
    const hoursMatch = intent.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)/i);
    const hours = hoursMatch ? parseFloat(hoursMatch[1]) : undefined;

    // Decision tree based on keyword matching
    // Time tracking (check BEFORE tickets — "log hours on ticket" should route here, not to tickets)
    if (/\b(?:hours?|hrs?)\b/.test(intent) && /\b(?:log|enter|add|record|track|create)\b/.test(intent)) {
      const params: Record<string, any> = {};
      if (hours) params.hoursWorked = hours;
      // Look for ticket ID pattern
      const ticketIdMatch = intent.match(/ticket\s*#?\s*(\d+)/i) || intent.match(/on\s+(\d+)/);
      if (ticketIdMatch) params.ticketID = parseInt(ticketIdMatch[1]);
      else if (numbers[0] && !hours) params.ticketID = numbers[0];
      else if (numbers.length > 1) params.ticketID = numbers.find(n => n > 100) || numbers[1]; // larger numbers are likely ticket IDs
      return {
        suggestedTool: 'autotask_create_time_entry',
        suggestedParams: params,
        description: 'Log a time entry (preview it with autotask_preview_time_entry first; the user confirms on the card)',
        requiredParams: [...(!params.ticketID ? ['ticketID'] : []), ...(!params.hoursWorked ? ['hoursWorked'] : [])],
      };
    }

    // Ticket operations
    if (/\b(?:tickets?|issues?|requests?)\b/.test(intent)) {
      if (/\b(?:delete|remove)\b/.test(intent) && /\battachments?\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_delete_ticket_attachment',
          suggestedParams: {},
          description: 'Delete a ticket attachment (irreversible)',
          requiredParams: ['ticketId', 'attachmentId'],
        };
      }
      if (/\b(?:update|change|modify|edit)\b(?:\s+\S+){0,2}?\s+notes?\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_update_ticket_note',
          suggestedParams: {},
          description: 'Update a note on a ticket',
          requiredParams: ['ticketId', 'noteId'],
        };
      }
      if (/\b(?:create|open|new|submit)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (numbers[0] !== undefined) params.companyID = numbers[0];
        if (quotedStrings[0]) params.title = quotedStrings[0];
        return {
          suggestedTool: 'autotask_create_ticket',
          suggestedParams: params,
          description: 'Create a new service ticket (preview it with autotask_preview_ticket first; the user confirms on the card)',
          // WYREAI-373: params.companyID === undefined, not a truthy check
          // — WYRE Technology's own company id (0) is a valid provided value.
          requiredParams: [...(params.companyID === undefined ? ['companyID'] : []), ...(!params.title ? ['title'] : [])],
        };
      }
      if (/\b(?:update|change|modify|edit|assign|reassign|close)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (numbers[0]) params.ticketId = numbers[0];
        return {
          suggestedTool: 'autotask_update_ticket',
          suggestedParams: params,
          description: 'Update an existing ticket',
          requiredParams: !params.ticketId ? ['ticketId'] : [],
        };
      }
      if (/\b(?:details?|info|view|show|get)\b/.test(intent) && numbers[0]) {
        return {
          suggestedTool: 'autotask_get_ticket_details',
          suggestedParams: { ticketID: numbers[0], fullDetails: true },
          description: 'Get full ticket details by ID',
          requiredParams: [],
        };
      }
      if (/\b(?:notes?|comments?)\b/.test(intent)) {
        if (/\b(?:add|create|post)\b/.test(intent)) {
          const params: Record<string, any> = {};
          if (numbers[0]) params.ticketId = numbers[0];
          return {
            suggestedTool: 'autotask_create_ticket_note',
            suggestedParams: params,
            description: 'Add a note to a ticket',
            requiredParams: [...(!params.ticketId ? ['ticketId'] : []), 'title', 'description'],
          };
        }
        const params: Record<string, any> = {};
        if (numbers[0]) params.ticketId = numbers[0];
        return {
          suggestedTool: 'autotask_search_ticket_notes',
          suggestedParams: params,
          description: 'List notes on a ticket',
          requiredParams: !params.ticketId ? ['ticketId'] : [],
        };
      }
      // Default: search tickets. searchTerm is a ticket-number prefix only —
      // company names resolve to companyID (WYREAI-368).
      const ticketSearch = await buildTicketSearchParams(
        rawIntent,
        (searchTerm) => this.autotaskService.searchCompanies({ searchTerm })
      );
      return {
        suggestedTool: 'autotask_search_tickets',
        suggestedParams: ticketSearch.suggestedParams,
        description: 'Search for tickets',
        requiredParams: ticketSearch.requiredParams,
      };
    }

    // Quote operations (check before company — "quote for client" should match quote, not company)
    if (/\b(?:quotes?|proposals?|estimates?)\b/.test(intent)) {
      if (/\b(?:item|line|add.*to)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (numbers[0]) params.quoteId = numbers[0];
        return {
          suggestedTool: 'autotask_create_quote_item',
          suggestedParams: params,
          description: 'Add a line item to a quote',
          requiredParams: [...(!params.quoteId ? ['quoteId'] : []), 'name', 'quantity', 'unitPrice'],
        };
      }
      if (/\b(?:create|new|build)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (quotedStrings[0]) params.name = quotedStrings[0];
        return {
          suggestedTool: 'autotask_create_quote',
          suggestedParams: params,
          description: 'Create a new quote',
          requiredParams: [...(!params.name ? ['name'] : []), 'companyID'],
        };
      }
      const params: Record<string, any> = {};
      if (numbers[0]) params.quoteId = numbers[0];
      return {
        suggestedTool: numbers[0] ? 'autotask_get_quote' : 'autotask_search_quotes',
        suggestedParams: params,
        description: numbers[0] ? 'Get quote details' : 'Search for quotes',
        requiredParams: [],
      };
    }

    // Company operations
    if (/\b(?:company|companies|organization|client|account)\b/.test(intent)) {
      if (/\b(?:create|new|add)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (quotedStrings[0]) params.companyName = quotedStrings[0];
        return {
          suggestedTool: 'autotask_create_company',
          suggestedParams: params,
          description: 'Create a new company',
          requiredParams: !params.companyName ? ['companyName'] : [],
        };
      }
      if (/\b(?:update|edit|modify)\b/.test(intent)) {
        const params: Record<string, any> = {};
        if (numbers[0]) params.id = numbers[0];
        return {
          suggestedTool: 'autotask_update_company',
          suggestedParams: params,
          description: 'Update company details',
          requiredParams: !params.id ? ['id'] : [],
        };
      }
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_companies',
        suggestedParams: params,
        description: 'Search for companies',
        requiredParams: [],
      };
    }

    // Contact operations
    if (/\b(?:contacts?|person|people)\b/.test(intent)) {
      if (/\b(?:create|new|add)\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_create_contact',
          suggestedParams: {},
          description: 'Create a new contact',
          requiredParams: ['firstName', 'lastName', 'companyID'],
        };
      }
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_contacts',
        suggestedParams: params,
        description: 'Search for contacts',
        requiredParams: [],
      };
    }

    // Project operations
    if (/\b(?:projects?)\b/.test(intent)) {
      if (/\b(?:create|new)\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_create_project',
          suggestedParams: {},
          description: 'Create a new project',
          requiredParams: ['projectName', 'companyID'],
        };
      }
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_projects',
        suggestedParams: params,
        description: 'Search for projects',
        requiredParams: [],
      };
    }

    // Resource operations
    if (/\b(?:resource|technician|tech|engineer|staff)\b/.test(intent)) {
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_resources',
        suggestedParams: params,
        description: 'Search for resources/technicians',
        requiredParams: [],
      };
    }

    // Expense operations
    if (/\b(?:expense|receipt)\b/.test(intent)) {
      if (/\b(?:create|new|submit)\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_create_expense_report',
          suggestedParams: {},
          description: 'Create an expense report',
          requiredParams: ['name', 'submitterId', 'weekEndingDate'],
        };
      }
      return {
        suggestedTool: 'autotask_search_expense_reports',
        suggestedParams: {},
        description: 'Search expense reports',
        requiredParams: [],
      };
    }

    // Configuration items / assets
    if (/\b(?:config|asset|device|hardware|ci)\b/.test(intent)) {
      const params: Record<string, any> = {};
      if (quotedStrings[0]) params.searchTerm = quotedStrings[0];
      return {
        suggestedTool: 'autotask_search_configuration_items',
        suggestedParams: params,
        description: 'Search configuration items/assets',
        requiredParams: [],
      };
    }

    // Product/service catalog
    if (/\b(?:product|service|bundle|catalog)\b/.test(intent)) {
      if (/\b(?:bundle)\b/.test(intent)) {
        return {
          suggestedTool: 'autotask_search_service_bundles',
          suggestedParams: {},
          description: 'Search service bundles',
          requiredParams: [],
        };
      }
      if (/\b(?:service)\b/.test(intent)) {
        if (/\b(?:create|new)\b/.test(intent)) {
          return {
            suggestedTool: 'autotask_create_service',
            suggestedParams: {},
            description: 'Create a service in the catalogue',
            requiredParams: ['name', 'billingCodeID', 'periodType', 'unitPrice'],
          };
        }
        if (/\b(?:update|change|modify|edit|rename)\b/.test(intent)) {
          return {
            suggestedTool: 'autotask_update_service',
            suggestedParams: {},
            description: 'Update a service in the catalogue',
            requiredParams: ['id'],
          };
        }
        return {
          suggestedTool: 'autotask_search_services',
          suggestedParams: {},
          description: 'Search services',
          requiredParams: [],
        };
      }
      return {
        suggestedTool: 'autotask_search_products',
        suggestedParams: {},
        description: 'Search products',
        requiredParams: [],
      };
    }

    // Charge operations
    if (/\b(?:charges?|material|cost)\b/.test(intent) && /\b(?:ticket|bill)\b/.test(intent)) {
      if (/\b(?:create|add|new)\b/.test(intent)) {
        const params: Record<string, any> = {};
        const ticketMatch = intent.match(/ticket\s*#?\s*(\d+)/i);
        if (ticketMatch) params.ticketID = parseInt(ticketMatch[1]);
        else if (numbers[0]) params.ticketID = numbers[0];
        return {
          suggestedTool: 'autotask_create_ticket_charge',
          suggestedParams: params,
          description: 'Create a ticket charge',
          requiredParams: [...(!params.ticketID ? ['ticketID'] : []), 'name', 'chargeType'],
        };
      }
      if (/\b(?:delete|remove)\b/.test(intent) && numbers[0]) {
        const deleteParams: Record<string, any> = { chargeId: numbers[0] };
        const ticketDeleteMatch = intent.match(/ticket\s*#?\s*(\d+)/i);
        if (ticketDeleteMatch) deleteParams.ticketId = parseInt(ticketDeleteMatch[1]);
        else if (numbers[1]) deleteParams.ticketId = numbers[1];
        return {
          suggestedTool: 'autotask_delete_ticket_charge',
          suggestedParams: deleteParams,
          description: 'Delete a ticket charge',
          requiredParams: [...(!deleteParams.ticketId ? ['ticketId'] : [])],
        };
      }
      const params: Record<string, any> = {};
      const ticketMatch = intent.match(/ticket\s*#?\s*(\d+)/i);
      if (ticketMatch) params.ticketId = parseInt(ticketMatch[1]);
      else if (numbers[0]) params.ticketId = numbers[0];
      return {
        suggestedTool: 'autotask_search_ticket_charges',
        suggestedParams: params,
        description: 'Search ticket charges',
        requiredParams: [],
      };
    }

    // Contract operations
    if (/\b(?:contract|agreement)s?\b/.test(intent) && /expir|renew|laps/.test(intent)) {
      return {
        suggestedTool: 'autotask_list_expiring_contracts',
        suggestedParams: {},
        description: 'List contracts expiring soon (or already expired)',
        requiredParams: [],
      };
    }
    if (/\b(?:contract|agreement)s?\b/.test(intent)) {
      return {
        suggestedTool: 'autotask_search_contracts',
        suggestedParams: {},
        description: 'Search contracts',
        requiredParams: [],
      };
    }

    // Invoice operations
    if (/\b(?:invoice|bill|billing)\b/.test(intent)) {
      return {
        suggestedTool: 'autotask_search_invoices',
        suggestedParams: {},
        description: 'Search invoices',
        requiredParams: [],
      };
    }

    // Field info / picklist
    if (/\b(?:field|picklist|dropdown|options)\b/.test(intent)) {
      const entityMatch = intent.match(/(?:for|on|of)\s+(\w+)/i);
      return {
        suggestedTool: 'autotask_get_field_info',
        suggestedParams: entityMatch ? { entityType: entityMatch[1] } : {},
        description: 'Get field definitions and picklist values',
        requiredParams: entityMatch ? [] : ['entityType'],
      };
    }

    // Queue / status / priority lookups
    if (/\b(?:queue|status|statuses|priorit)\b/.test(intent)) {
      if (/\bqueue\b/.test(intent)) return { suggestedTool: 'autotask_list_queues', suggestedParams: {}, description: 'List ticket queues', requiredParams: [] };
      if (/\bstatus\b/.test(intent)) return { suggestedTool: 'autotask_list_ticket_statuses', suggestedParams: {}, description: 'List ticket statuses', requiredParams: [] };
      return { suggestedTool: 'autotask_list_ticket_priorities', suggestedParams: {}, description: 'List ticket priorities', requiredParams: [] };
    }

    // Connection test
    if (/\b(?:test|connect|connection|ping|health)\b/.test(intent)) {
      return {
        suggestedTool: 'autotask_test_connection',
        suggestedParams: {},
        description: 'Test API connection',
        requiredParams: [],
      };
    }

    // Fallback: suggest list_categories
    return {
      suggestedTool: 'autotask_list_categories',
      suggestedParams: {},
      description: 'Could not determine intent. Use autotask_list_categories to discover available tool categories.',
      requiredParams: [],
    };
  }

  /**
   * List all available tools
   */
  async listTools(): Promise<McpTool[]> {
    if (this.lazyLoading) {
      // In lazy loading mode, expose the meta-tools plus every tool that links an
      // MCP Apps card. A host renders a card only for the tool the model actually
      // called, by reading that tool's _meta from tools/list; a card tool reached
      // through autotask_execute_tool never renders. So card tools are listed
      // directly (they stay reachable through the meta-tools as well).
      // Tools a card calls but that have no card of their own are listed
      // app-only, so the card's call reaches them (see CARD_CALLED_TOOLS).
      const listed = TOOL_DEFINITIONS.filter(
        t => META_TOOL_NAMES.has(t.name) || hasUiResource(t) || CARD_CALLED_TOOLS.has(t.name)
      ).map(t => (CARD_CALLED_TOOLS.has(t.name) ? asAppOnly(t) : t));
      this.logger.debug(`Lazy loading mode: exposing ${listed.length} tools (meta-tools + card tools; ${TOOL_DEFINITIONS.length} total available)`);
      return listed;
    }
    this.logger.debug(`Listed ${TOOL_DEFINITIONS.length} available tools`);
    return TOOL_DEFINITIONS;
  }

  private async loadParent(kind: 'Ticket' | 'Task', id: number): Promise<{ assignedResourceID?: number | null; assignedResourceRoleID?: number | null }> {
    const parent = kind === 'Ticket'
      ? await this.autotaskService.getTicket(id)
      : await this.autotaskService.getTask(id);
    if (parent === null) {
      throw new Error(`No ${kind} found matching "${id}"`);
    }
    return parent as { assignedResourceID?: number | null; assignedResourceRoleID?: number | null };
  }

  /**
   * The roleID for a ticket/task time entry when the caller named none.
   *
   * The parent's assigned role is only right when the parent is assigned to
   * the SAME resource logging the time: a roleID must be one of the entry's
   * resource's own roles, so a ticket assigned to a colleague contributes
   * nothing. Everything else resolves from the resource's active roles.
   */
  private async resolveTimeEntryRoleID(a: Record<string, any>): Promise<number> {
    const kind: 'Ticket' | 'Task' = a.taskID ? 'Task' : 'Ticket';
    const parent = await this.loadParent(kind, a.taskID ?? a.ticketID);
    if (parent.assignedResourceRoleID != null && parent.assignedResourceID === a.resourceID) {
      return parent.assignedResourceRoleID;
    }
    return this.autotaskService.resolveRoleForResource(a.resourceID);
  }

  /**
   * Autotask refuses a ticket that names an assigned resource without that
   * resource's role. Fill the role from the resource's own assignments (or
   * the caller's role name) so a caller need not know role ids.
   */
  private async fillAssignedResourceRole(payload: Record<string, any>, roleName?: string): Promise<void> {
    if (payload.assignedResourceID == null || payload.assignedResourceRoleID != null) {
      return;
    }
    payload.assignedResourceRoleID = await this.autotaskService.resolveRoleForResource(payload.assignedResourceID, roleName);
  }

  /**
   * Dispatch table: maps tool names to handler functions
   */
  private getDispatchTable(): Map<string, (args: any) => Promise<{ result: any; message: string }>> {
    const s = this.autotaskService;
    type H = (args: any) => Promise<{ result: any; message: string }>;
    return new Map<string, H>([
      // Connection
      ['autotask_test_connection', async () => {
        const ok = await s.testConnection();
        if (!ok) {
          throw new Error('Connection to Autotask API failed. Verify AUTOTASK_USERNAME, AUTOTASK_SECRET, and AUTOTASK_INTEGRATION_CODE are configured correctly and that the API user has at least read access to Companies.');
        }
        return { result: { success: true }, message: 'Successfully connected to Autotask API' };
      }],

      // Companies
      ['autotask_get_company', async (a) => {
        // companyID 0 is the root company: explicit checks, never truthy.
        const id = a.companyID;
        if (id === undefined || id === null || typeof id !== 'number' || !Number.isInteger(id) || id < 0) {
          throw new Error('companyID is required and must be a non-negative integer');
        }
        const company = await s.getCompany(id);
        if (company === null || company === undefined) return { result: null, message: '' };
        const result: Record<string, any> = { ...company };
        const picklistLabels = await this.resolveCompanyPicklistLabels(company as Record<string, any>);
        if (Object.keys(picklistLabels).length > 0) result.picklistLabels = picklistLabels;
        return { result, message: `Company ${id} retrieved successfully` };
      }],
      ['autotask_search_companies', async (a) => {
        const r = await s.searchCompanies(a); return { result: r, message: `Found ${r.length} companies` };
      }],
      ['autotask_create_company', async (a) => {
        const id = await s.createCompany(a); return { result: id, message: `Successfully created company with ID: ${id}` };
      }],
      ['autotask_update_company', async (a) => {
        await s.updateCompany(a.id, a); return { result: undefined, message: `Successfully updated company ID: ${a.id}` };
      }],
      ['autotask_get_company_site_configuration', async (a) => {
        const r = await s.getCompanySiteConfigurations(a.companyId);
        return { result: r, message: `Found ${r.length} site configuration record(s) for company ${a.companyId}` };
      }],
      ['autotask_update_company_site_configuration', async (a) => {
        await s.updateCompanySiteConfiguration(a.id, a.updates || {});
        return { result: undefined, message: `Successfully updated company site configuration ID: ${a.id}` };
      }],

      // Contacts
      ['autotask_search_contacts', async (a) => {
        const r = await s.searchContacts(a); return { result: r, message: `Found ${r.length} contacts` };
      }],
      ['autotask_create_contact', async (a) => {
        const id = await s.createContact(a); return { result: id, message: `Successfully created contact with ID: ${id}` };
      }],
      ['autotask_update_contact', async (a) => {
        return updateContactGuarded(a, s);
      }],

      // Tickets
      ['autotask_search_tickets', async (a) => {
        // Elicitation for zero-filter ticket searches. WYREAI-373:
        // a.companyID !== undefined, not truthy — WYRE Technology's own
        // company id is 0, and a bare `|| a.companyID` treats that as "no
        // filter provided," triggering an unwanted date-range elicitation
        // and effectively dropping the company scope on the search.
        const hasFilters = a.searchTerm || a.companyID !== undefined || a.contactID || a.status !== undefined ||
          a.priority !== undefined || a.queueID !== undefined ||
          a.assignedResourceID || a.unassigned || a.createdAfter || a.createdBefore || a.lastActivityAfter;
        if (!hasFilters && this.mcpServer) {
          const dateChoice = await this.elicitDateRange();
          if (dateChoice) a = { ...a, ...dateChoice };
        }
        const { companyID, ...rest } = a;
        const opts = { ...rest, ...(companyID !== undefined && { companyId: companyID }) };
        const r = await s.searchTickets(opts);
        return { result: r, message: `Found ${r.length} tickets` };
      }],
      ['autotask_get_ticket_details', async (a) => {
        const r = await s.getTicket(a.ticketID, a.fullDetails);
        // WYREAI-527: a ticket only carries configurationItemID, which tells
        // the model nothing on its own. Resolve the linked CI (best-effort —
        // a failed lookup must never fail the ticket fetch).
        // The contact is resolved the same way so the model gets a name, not
        // just contactID.
        if (r) {
          const [ci, contact] = await Promise.all([
            typeof r.configurationItemID === 'number'
              ? this.resolveLinkedConfigurationItem(r.configurationItemID)
              : Promise.resolve(null),
            typeof r.contactID === 'number'
              ? this.resolveTicketContact(r.contactID)
              : Promise.resolve(null),
          ]);
          if (ci) (r as Record<string, unknown>).configurationItem = ci;
          if (contact) (r as Record<string, unknown>).contact = contact;
        }
        return { result: r, message: 'Ticket details retrieved successfully' };
      }],
      ['autotask_create_ticket', async (a) => {
        const built = buildTicketPayload(a);
        await this.fillAssignedResourceRole(built, a.assignedResourceRoleName);
        // Same required-field and custom-field checks as the preview, before the POST.
        const payload = await assertEntityValid('Tickets', built, this.picklistCache, this.logger);
        const id = await s.createTicket(payload);
        return { result: id, message: `Successfully created ticket with ID: ${id}` };
      }],
      // Confirmation cards: read-only drafts of the two create calls. They
      // write nothing; callTool turns the draft into card + text.
      ['autotask_preview_ticket', async (a) => {
        const payload = buildTicketPayload(a);
        await this.fillAssignedResourceRole(payload, a.assignedResourceRoleName);
        const draft = await buildTicketDraft(payload, {
          service: s, picklists: this.picklistCache, logger: this.logger, requiredFields: this.requiredFields,
        });
        return { result: draft, message: 'Ticket draft prepared. Nothing has been created.' };
      }],
      ['autotask_preview_time_entry', async (a) => {
        const draft = await buildTimeEntryDraft({ ...a }, {
          service: s, picklists: this.picklistCache, logger: this.logger, requiredFields: this.requiredFields,
        });
        return { result: draft, message: 'Time entry draft prepared. Nothing has been created.' };
      }],
      ['autotask_preview_company', async (a) => {
        const draft = await buildCompanyDraft(a, {
          service: s, picklists: this.picklistCache, logger: this.logger, requiredFields: this.requiredFields,
        });
        return { result: draft, message: 'Company draft prepared. Nothing has been created.' };
      }],
      ['autotask_preview_contact', async (a) => {
        const draft = await buildContactDraft(a, {
          service: s, picklists: this.picklistCache, logger: this.logger, requiredFields: this.requiredFields,
        });
        return { result: draft, message: 'Contact draft prepared. Nothing has been created.' };
      }],
      ['autotask_preview_configuration_item', async (a) => {
        const draft = await buildConfigurationItemDraft(a, {
          service: s, picklists: this.picklistCache, logger: this.logger, requiredFields: this.requiredFields,
        });
        return { result: draft, message: 'Configuration item draft prepared. Nothing has been created.' };
      }],
      // The record previews (opportunity, quote, project, ... ticket charge) share one builder.
      ...RECORD_KINDS.map((kind): [string, H] => [PREVIEW_TOOL_FOR_KIND[kind], async (a) => {
        const draft = await buildRecordDraft(kind, a, {
          service: s, picklists: this.picklistCache, logger: this.logger, requiredFields: this.requiredFields,
        });
        return { result: draft, message: `${draft._card.heading.replace(/^Create /, '')} draft prepared. Nothing has been created.` };
      }]),
      ['autotask_update_ticket', async (a) => {
        const { ticketId, ...rest } = a;
        const payload = buildTicketPayload(rest);
        await this.fillAssignedResourceRole(payload, rest.assignedResourceRoleName);
        await s.updateTicket(ticketId, payload);
        return { result: ticketId, message: `Successfully updated ticket ${ticketId}` };
      }],
      // Ticket Charges
      ['autotask_get_ticket_charge', async (a) => {
        const r = await s.getTicketCharge(a.chargeId);
        if (!r) return { result: null, message: `No ticket charge found with ID ${a.chargeId}` };
        return { result: r, message: 'Ticket charge retrieved successfully' };
      }],
      ['autotask_search_ticket_charges', async (a) => {
        const r = await s.searchTicketCharges(a);
        return { result: r, message: `Found ${r.length} ticket charges` };
      }],
      ['autotask_create_ticket_charge', async (a) => {
        const id = await s.createTicketCharge(ticketChargeCreatePayload(a));
        return { result: id, message: `Successfully created ticket charge with ID: ${id}` };
      }],
      ['autotask_update_ticket_charge', async (a) => {
        const { chargeId, ...updates } = a;
        await s.updateTicketCharge(chargeId, updates);
        return { result: chargeId, message: `Successfully updated ticket charge ${chargeId}` };
      }],
      ['autotask_delete_ticket_charge', async (a) => {
        await s.deleteTicketCharge(a.ticketId, a.chargeId);
        return { result: a.chargeId, message: `Successfully deleted ticket charge ${a.chargeId}` };
      }],

      // Ticket History (read-only audit trail)
      ['autotask_get_ticket_history', async (a) => {
        const r = await s.getTicketHistory(a.historyId);
        if (!r) return { result: null, message: `No ticket history entry found with ID ${a.historyId}` };
        return { result: r, message: 'Ticket history entry retrieved successfully' };
      }],
      ['autotask_search_ticket_history', async (a) => {
        const r = await s.searchTicketHistory({ ticketId: a.ticketId, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} ticket history entries for ticket ${a.ticketId}` };
      }],

      // Service Calls
      ['autotask_get_service_call', async (a) => {
        const r = await s.getServiceCall(a.serviceCallId);
        if (!r) return { result: null, message: `No service call found with ID ${a.serviceCallId}` };
        return { result: r, message: 'Service call retrieved successfully' };
      }],
      ['autotask_search_service_calls', async (a) => {
        const r = await s.searchServiceCalls(a);
        return { result: r, message: `Found ${r.length} service calls` };
      }],
      ['autotask_create_service_call', async (a) => {
        const id = await s.createServiceCall(serviceCallCreatePayload(a));
        return { result: id, message: `Successfully created service call with ID: ${id}` };
      }],
      ['autotask_update_service_call', async (a) => {
        const { serviceCallId, ...updates } = a;
        await s.updateServiceCall(serviceCallId, updates);
        return { result: serviceCallId, message: `Successfully updated service call ${serviceCallId}` };
      }],
      ['autotask_delete_service_call', async (a) => {
        await s.deleteServiceCall(a.serviceCallId);
        return { result: a.serviceCallId, message: `Successfully deleted service call ${a.serviceCallId}` };
      }],

      // ServiceCallTickets
      ['autotask_search_service_call_tickets', async (a) => {
        const r = await s.searchServiceCallTickets(a);
        return { result: r, message: `Found ${r.length} service call tickets` };
      }],
      ['autotask_create_service_call_ticket', async (a) => {
        const id = await s.createServiceCallTicket(a);
        return { result: id, message: `Successfully linked ticket to service call, record ID: ${id}` };
      }],
      ['autotask_delete_service_call_ticket', async (a) => {
        await s.deleteServiceCallTicket(a.serviceCallTicketId);
        return { result: a.serviceCallTicketId, message: `Successfully removed ticket from service call` };
      }],

      // ServiceCallTicketResources
      ['autotask_search_service_call_ticket_resources', async (a) => {
        const r = await s.searchServiceCallTicketResources(a);
        return { result: r, message: `Found ${r.length} service call ticket resources` };
      }],
      ['autotask_create_service_call_ticket_resource', async (a) => {
        const id = await s.createServiceCallTicketResource(a);
        return { result: id, message: `Successfully assigned resource to service call ticket, record ID: ${id}` };
      }],
      ['autotask_delete_service_call_ticket_resource', async (a) => {
        await s.deleteServiceCallTicketResource(a.serviceCallTicketResourceId);
        return { result: a.serviceCallTicketResourceId, message: `Successfully removed resource from service call ticket` };
      }],


      // Time entries
      ['autotask_create_time_entry', async (a) => {
        // projectID was advertised until #278, so stale callers still send it.
        if (a.projectID !== undefined) {
          throw new Error(`Autotask time entries cannot be logged against a project. Log the time against a task within project ${a.projectID} (taskID), against a ticket (ticketID), or omit both for Regular Time.`);
        }
        // If no resource specified at all, prompt the user
        if (!a.resourceID && !a.resourceName) {
          return { result: null, message: 'Please specify who is logging this time. Provide a resourceName (e.g., "Will Spence") or resourceID.' };
        }
        // Resolve resourceName to resourceID via SDK helper
        if (a.resourceName && !a.resourceID) {
          const resource = await s.resolveResourceByName(a.resourceName);
          if (!resource) {
            throw new Error(`No resource found matching "${a.resourceName}"`);
          }
          a.resourceID = resource.id;
          delete a.resourceName;
        }
        // For Regular Time entries (no ticket/task), handle category
        const isRegularTime = !a.ticketID && !a.taskID;
        if (isRegularTime) {
          if (!a.category && !a.internalBillingCodeID) {
            // List available categories and prompt user
            const categories = await s.getInternalBillingCodeNames();
            return { result: null, message: `Please specify a category for this Regular Time entry. Available categories: ${categories.join(', ')}` };
          }
          if (a.category && !a.internalBillingCodeID) {
            const billingCode = await s.resolveInternalBillingCodeByName(a.category);
            if (!billingCode) {
              const categories = await s.getInternalBillingCodeNames();
              throw new Error(`No category found matching "${a.category}". Available categories: ${categories.join(', ')}`);
            }
            a.internalBillingCodeID = billingCode.id;
            delete a.category;
          }
        } else {
          // A ticket/task time entry must carry a roleID, and it must be one
          // of THIS resource's roles. Order: a role named by the caller; the
          // parent's assigned role when the parent is assigned to this same
          // resource; else the resource's own roles (their only one, or an
          // error that lists them by name).
          if (!a.roleID) {
            a.roleID = a.roleName
              ? await s.resolveRoleForResource(a.resourceID, a.roleName)
              : await this.resolveTimeEntryRoleID(a);
          }
        }
        delete a.roleName;
        // billingCodeID (work type) belongs to ticket/task entries only; Regular
        // Time takes its work type from the category, so it is ignored there.
        if (isRegularTime) delete a.billingCodeID;
        for (const key of ['startDateTime', 'endDateTime']) {
          if (a[key]) a[key] = normaliseDateTime(String(a[key]), key);
        }
        await assertEntityValid('TimeEntries', a, this.picklistCache, this.logger);
        const id = await s.createTimeEntry(a); return { result: id, message: `Successfully created time entry with ID: ${id}` };
      }],

      ['autotask_update_time_entry', async (a) => {
        const { id, roleName } = a;
        const payload = pickGiven(a, [
          'roleID', 'dateWorked', 'startDateTime', 'endDateTime', 'hoursWorked', 'summaryNotes', 'internalNotes',
          'contractID', 'contractServiceID', 'billingCodeID', 'showOnInvoice', 'isNonBillable',
        ]);
        for (const key of ['startDateTime', 'endDateTime']) {
          if (payload[key]) payload[key] = normaliseDateTime(String(payload[key]), key);
        }
        if (roleName !== undefined && payload.roleID === undefined) {
          // A role name is only meaningful for the resource that logged the time.
          const entry = await s.getTimeEntry(id);
          if (!entry || !entry.resourceID) {
            throw new Error(`Time entry ${id} not found or has no resource; cannot resolve roleName "${roleName}". Pass roleID instead.`);
          }
          payload.roleID = await s.resolveRoleForResource(entry.resourceID, roleName);
        }
        if (Object.keys(payload).length === 0) {
          throw new Error('No fields to update. Provide at least one of roleID, roleName, dateWorked, startDateTime, endDateTime, hoursWorked, summaryNotes, internalNotes, contractID, contractServiceID, billingCodeID, showOnInvoice, isNonBillable.');
        }
        await s.updateTimeEntry(id, payload);
        return { result: id, message: `Successfully updated time entry ${id}` };
      }],

      // Projects
      ['autotask_search_projects', async (a) => {
        const r = await s.searchProjects(a); return { result: r, message: `Found ${r.length} projects` };
      }],
      ['autotask_create_project', async (a) => {
        const projectData = { ...a };
        // Map startDate/endDate (YYYY-MM-DD) to startDateTime/endDateTime (ISO) expected by the API
        if (projectData.startDate && !projectData.startDateTime) {
          projectData.startDateTime = `${projectData.startDate}T00:00:00Z`;
          delete projectData.startDate;
        }
        if (projectData.endDate && !projectData.endDateTime) {
          projectData.endDateTime = `${projectData.endDate}T00:00:00Z`;
          delete projectData.endDate;
        }
        const id = await s.createProject(projectData); return { result: id, message: `Successfully created project with ID: ${id}` };
      }],
      ['autotask_update_project', async (a) => {
        const { projectId, ...rest } = a;
        const updates: Record<string, any> = {};
        for (const key of [
          'projectName',
          'description',
          'status',
          'departmentID',
          'assignedResourceID',
          'assignedResourceRoleID',
          'projectLeadResourceID',
          'startDateTime',
          'endDateTime',
          'estimatedTime',
          'userDefinedFields',
          'contractID'
        ]) {
          if (rest[key] !== undefined) updates[key] = rest[key];
        }
        await s.updateProject(projectId, updates);
        return { result: undefined, message: `Successfully updated project ID: ${projectId}` };
      }],

      // Resources
      ['autotask_search_resources', async (a) => {
        const r = await s.searchResources(a); return { result: r, message: `Found ${r.length} resources` };
      }],
      ['autotask_search_resource_roles', async (a) => {
        let resourceId: number | undefined = a.resourceId;
        if (resourceId === undefined && a.resourceName) {
          const resource = await s.resolveResourceByName(a.resourceName);
          if (!resource) {
            throw new Error(`No resource found matching "${a.resourceName}"`);
          }
          resourceId = resource.id;
        }
        if (resourceId === undefined) {
          throw new Error('Provide resourceId or resourceName.');
        }
        const r = await s.searchResourceRoles(resourceId, a.includeInactive === true);
        return {
          result: r,
          message: r.length === 0
            ? `Resource ${resourceId} has no ${a.includeInactive ? '' : 'active '}roles.`
            : `Resource ${resourceId} holds ${r.length} role(s): ${r.map(x => `${x.roleName} (roleID ${x.roleID})`).join(', ')}`
        };
      }],

      // Configuration Items
      ['autotask_search_configuration_items', async (a) => {
        const r = await s.searchConfigurationItems(a); return { result: r, message: `Found ${r.length} configuration items` };
      }],
      ['autotask_create_configuration_item', async (a) => {
        if (a.productID === undefined || a.productID === null) {
          throw new Error(
            'productID is required: a configuration item has no default product. Search products by the model code (manufacturerProductName) with autotask_search_products, then pass that product\'s id.',
          );
        }
        // Only the tool's own arguments go to Autotask (not the companyId/CompanyID aliases callTool adds).
        const allowDuplicateSerial = a.allowDuplicateSerial;
        const payload: Record<string, any> = {};
        for (const key of CONFIGURATION_ITEM_ARG_KEYS) {
          if (key !== 'allowDuplicateSerial' && a[key] !== undefined) payload[key] = a[key];
        }
        payload.isActive = payload.isActive ?? true;

        // Same required-field and picklist checks as the preview, before the POST.
        // An unavailable check is skipped (Autotask still validates).
        const check = await this.requiredFields.check('ConfigurationItems', payload, { checkUnknown: false });
        const problems = check.checked ? describeFieldCheck(check) : [];
        if (problems.length > 0) {
          throw new Error(
            `Autotask would reject this configuration item as it stands:\n${problems.map((p) => `- ${p}`).join('\n')}\nFix these, then call autotask_preview_configuration_item again.`,
          );
        }

        if (typeof payload.serialNumber === 'string' && payload.serialNumber.trim() !== '' && allowDuplicateSerial !== true) {
          const existing = await s.searchConfigurationItems({
            companyID: payload.companyID, serialNumber: payload.serialNumber, isActive: true, pageSize: 25,
          } as any);
          const same = existing.filter(
            (c) => String(c.serialNumber ?? '').trim().toLowerCase() === payload.serialNumber.trim().toLowerCase(),
          );
          if (same.length > 0) {
            throw new Error(
              `Not created: serial number "${payload.serialNumber}" is already on an active configuration item for this company (configuration item ${same.map((c) => c.id).join(', ')}). If this really is another item, call again with allowDuplicateSerial: true.`,
            );
          }
        }
        const id = await s.createConfigurationItem(payload);
        return { result: id, message: `Successfully created configuration item with ID: ${id}` };
      }],
      ['autotask_update_configuration_item', async (a) => {
        const { id, ...rest } = a;
        const named = Object.keys(rest).filter((k) => rest[k] !== undefined);
        const refused = named.filter((k) => !CONFIGURATION_ITEM_UPDATABLE_FIELDS.includes(k));
        if (refused.length > 0) {
          throw new Error(
            `Cannot update ${refused.join(', ')}. Updatable fields: ${CONFIGURATION_ITEM_UPDATABLE_FIELDS.join(', ')}.`,
          );
        }
        if (named.length === 0) {
          throw new Error(`Nothing to update: pass at least one of ${CONFIGURATION_ITEM_UPDATABLE_FIELDS.join(', ')}.`);
        }
        const before = await s.getConfigurationItem(id);
        if (!before) throw new Error(`No configuration item found with ID ${id}.`);
        const updates: Record<string, any> = {};
        for (const k of named) updates[k] = rest[k];
        await s.updateConfigurationItem(id, updates);
        // Read it back so the caller sees what Autotask holds, not just what was sent.
        const after = await safelyRead(() => s.getConfigurationItem(id));
        const changes: Record<string, { before: unknown; after: unknown }> = {};
        for (const k of named) {
          changes[k] = { before: (before as Record<string, any>)[k] ?? null, after: (after as Record<string, any> | null)?.[k] ?? updates[k] };
        }
        return { result: { id, changes }, message: `Successfully updated configuration item ${id}` };
      }],

      // Contracts
      ['autotask_search_contracts', async (a) => {
        const r = await s.searchContracts(a); return { result: r, message: `Found ${r.length} contracts` };
      }],
      ['autotask_get_contract', async (a) => {
        const r = await s.getContract(a.id); return { result: r, message: `Retrieved contract ${a.id}` };
      }],
      ['autotask_search_contract_services', async (a) => {
        const r = await s.searchContractServices({ contractID: a.contractID, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} service lines on contract ${a.contractID}` };
      }],
      ['autotask_search_contract_service_units', async (a) => {
        const r = await s.searchContractServiceUnits({ contractID: a.contractID, activeOn: a.activeOn, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} unit rows on contract ${a.contractID}${a.activeOn ? ` active on ${a.activeOn}` : ' active today'}` };
      }],
      ['autotask_search_contract_service_bundles', async (a) => {
        const r = await s.searchContractServiceBundles({ contractID: a.contractID, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} bundle lines on contract ${a.contractID}` };
      }],
      ['autotask_search_contract_service_bundle_units', async (a) => {
        const r = await s.searchContractServiceBundleUnits({ contractID: a.contractID, activeOn: a.activeOn, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} bundle unit rows on contract ${a.contractID}` };
      }],
      ['autotask_get_contract_recurring_lines', async (a) => {
        const r = await s.getContractRecurringLines({ contractID: a.contractID, activeOn: a.activeOn });
        return { result: r, message: `${r.lines.length} recurring lines on contract ${a.contractID}, $${r.monthlyTotal.toFixed(2)}/month as of ${r.activeOn}` };
      }],
      ['autotask_list_expiring_contracts', async (a) => {
        const r = await s.listExpiringContracts(a);
        return { result: r, message: `Found ${r.length} contracts with end dates within ${a.daysAhead ?? 60} days` };
      }],
      ['autotask_create_contracts_bulk', async (a) => {
        const r = await s.createContracts(a.contracts);
        const ok = r.filter((item) => item.success).length;
        return { result: r, message: `Created ${ok}/${r.length} contracts` };
      }],
      ['autotask_create_contract', async (a) => {
        const id = await s.createContract(a); return { result: id, message: `Successfully created contract with ID: ${id}` };
      }],
      ['autotask_update_contract', async (a) => {
        const { id, ...rest } = a;
        await s.updateContract(id, rest); return { result: undefined, message: `Successfully updated contract ID: ${id}` };
      }],
      ['autotask_create_contract_service', async (a) => {
        const id = await s.createContractService(a); return { result: id, message: `Successfully created contract service with ID: ${id}` };
      }],
      ['autotask_update_contract_service', async (a) => {
        const { id, ...rest } = a;
        await s.updateContractService(id, rest); return { result: undefined, message: `Successfully updated contract service ID: ${id}` };
      }],
      ['autotask_create_contract_service_adjustment', async (a) => {
        if ((a.contractServiceID == null) === (a.serviceID == null)) {
          throw new Error('Pass exactly one of contractServiceID or serviceID.');
        }
        const id = await s.createContractServiceAdjustment(pickGiven(a, [
          'contractID', 'effectiveDate', 'unitChange', 'contractServiceID', 'serviceID', 'adjustedUnitPrice', 'adjustedUnitCost',
        ]));
        return { result: id, message: `Successfully created contract service adjustment with ID: ${id}` };
      }],

      // Contract milestones
      ['autotask_create_contract_milestone', async (a) => {
        assertMilestoneStatus(a.status);
        return createMilestoneGuarded(pickGiven(a, MILESTONE_CREATE_FIELDS), a.confirmReadyToBill === true, s);
      }],
      ['autotask_update_contract_milestone', async (a) => {
        assertMilestoneStatus(a.status);
        const payload = pickGiven(a, MILESTONE_UPDATE_FIELDS);
        assertHasChanges(payload, MILESTONE_UPDATE_FIELDS);
        return updateMilestoneGuarded(a.id, a.contractID, payload, a.confirmReadyToBill === true, s);
      }],

      // Service catalogue
      ['autotask_create_service', async (a) => {
        const id = await s.createService(pickGiven(a, SERVICE_FIELDS));
        return { result: id, message: `Successfully created service with ID: ${id}` };
      }],
      ['autotask_update_service', async (a) => {
        const payload = pickGiven(a, SERVICE_FIELDS);
        assertHasChanges(payload, SERVICE_FIELDS);
        await s.updateService(a.id, payload);
        return { result: a.id, message: `Successfully updated service ${a.id}` };
      }],

      // Secondary resources
      ['autotask_create_ticket_secondary_resource', async (a) => {
        const id = await s.createTicketSecondaryResource(a.ticketID, { resourceID: a.resourceID, roleID: a.roleID });
        return { result: id, message: `Successfully added secondary resource to ticket, record ID: ${id}` };
      }],
      ['autotask_create_task_secondary_resource', async (a) => {
        const id = await s.createTaskSecondaryResource(a.taskID, { resourceID: a.resourceID, roleID: a.roleID });
        return { result: id, message: `Successfully added secondary resource to task, record ID: ${id}` };
      }],

      // Raw REST passthrough (escape hatch)
      ['autotask_raw_request', async (a) => {
        const refusal = rawContactWriteRefusal(a.method, a.path);
        if (refusal) throw new Error(refusal);
        const r = await s.rawRequest(a.method, a.path, a.body, a.queryParams);
        return { result: r, message: `Autotask ${a.method} ${a.path} completed` };
      }],

      // Invoices
      ['autotask_search_invoices', async (a) => {
        const r = await s.searchInvoices(a); return { result: r, message: `Found ${r.length} invoices` };
      }],
      ['autotask_get_invoice_details', async (a) => {
        const r = await s.getInvoiceDetails(a.invoiceId);
        const count = r?.lineItems?.length ?? 0;
        return { result: r, message: r ? `Invoice ${a.invoiceId} retrieved with ${count} line items` : `Invoice ${a.invoiceId} not found` };
      }],

      // Tasks
      ['autotask_search_tasks', async (a) => {
        const r = await s.searchTasks(a); return { result: r, message: `Found ${r.length} tasks` };
      }],
      ['autotask_create_task', async (a) => {
        const taskData = { ...a, taskType: a.taskType ?? 1 };
        const id = await s.createTask(taskData); return { result: id, message: `Successfully created task with ID: ${id}` };
      }],
      ['autotask_update_task', async (a) => {
        const payload = pickGiven(a, TASK_UPDATABLE_FIELDS);
        assertHasChanges(payload, TASK_UPDATABLE_FIELDS);
        await s.updateTask(a.id, { ...payload, projectID: a.projectID });
        return { result: a.id, message: `Successfully updated task ${a.id}` };
      }],

      // Phases
      ['autotask_list_phases', async (a) => {
        const r = await s.searchPhases(a.projectID, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} phases` };
      }],
      ['autotask_create_phase', async (a) => {
        const id = await s.createPhase(a); return { result: id, message: `Successfully created phase with ID: ${id}` };
      }],

      // Notes (ticket/project/company)
      ['autotask_get_ticket_note', async (a) => {
        const r = await s.getTicketNote(a.ticketId, a.noteId); return { result: r, message: 'Ticket note retrieved successfully' };
      }],
      ['autotask_search_ticket_notes', async (a) => {
        const r = await s.searchTicketNotes(a.ticketId, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} ticket notes` };
      }],
      ['autotask_create_ticket_note', async (a) => {
        if (a.noteType === undefined || a.noteType === null) {
          throw new Error('noteType is required. Picklist values are tenant-specific — call autotask_get_field_info with entityType "TicketNotes" and fieldName "noteType" to discover the correct ID.');
        }
        if (a.publish === undefined || a.publish === null) {
          throw new Error('publish is required and security-sensitive (controls client visibility). Picklist values are tenant-specific — call autotask_get_field_info with entityType "TicketNotes" and fieldName "publish" to discover the correct ID.');
        }
        const id = await s.createTicketNote(a.ticketId, {
          title: a.title || 'Note',
          description: a.description,
          noteType: a.noteType,
          publish: a.publish
        });
        return { result: id, message: `Successfully created ticket note with ID: ${id}` };
      }],
      ['autotask_update_ticket_note', async (a) => {
        const fields = ['title', 'description', 'noteType', 'publish'];
        const payload = pickGiven(a, fields);
        assertHasChanges(payload, fields);
        await s.updateTicketNote(a.ticketId, a.noteId, payload);
        return { result: a.noteId, message: `Successfully updated ticket note ${a.noteId}` };
      }],
      // Ticket Checklist Items
      ['autotask_search_ticket_checklist_items', async (a) => {
        const r = await s.searchTicketChecklistItems(a.ticketId);
        return { result: r, message: `Found ${r.length} checklist items` };
      }],
      ['autotask_create_ticket_checklist_item', async (a) => {
        const id = await s.createTicketChecklistItem(a.ticketId, {
          itemName: a.itemName,
          position: a.position,
          isCompleted: a.isCompleted
        });
        return { result: id, message: `Successfully created ticket checklist item with ID: ${id}` };
      }],
      ['autotask_update_ticket_checklist_item', async (a) => {
        await s.updateTicketChecklistItem(a.ticketId, a.itemId, {
          itemName: a.itemName,
          isCompleted: a.isCompleted,
          position: a.position
        });
        return { result: a.itemId, message: `Successfully updated ticket checklist item ${a.itemId}` };
      }],
      ['autotask_delete_ticket_checklist_item', async (a) => {
        await s.deleteTicketChecklistItem(a.ticketId, a.itemId);
        return { result: a.itemId, message: `Successfully deleted ticket checklist item ${a.itemId}` };
      }],

      ['autotask_get_project_note', async (a) => {
        const r = await s.getProjectNote(a.projectId, a.noteId); return { result: r, message: 'Project note retrieved successfully' };
      }],
      ['autotask_search_project_notes', async (a) => {
        const r = await s.searchProjectNotes(a.projectId, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} project notes` };
      }],
      ['autotask_create_project_note', async (a) => {
        const id = await s.createProjectNote(a.projectId, { title: a.title, description: a.description, noteType: a.noteType, publish: a.publish ?? 1, isAnnouncement: a.isAnnouncement ?? false });
        return { result: id, message: `Successfully created project note with ID: ${id}` };
      }],
      ['autotask_update_project_note', async (a) => {
        const { projectId, noteId, title, description, noteType, publish } = a;
        const fields: Record<string, any> = { title, description, noteType, publish };
        const payload: Record<string, any> = {};
        for (const [k, v] of Object.entries(fields)) if (v !== undefined) payload[k] = v;
        if (Object.keys(payload).length === 0) {
          throw new Error('No fields to update. Provide at least one of title, description, noteType, publish.');
        }
        await s.updateProjectNote(projectId, noteId, payload);
        return { result: noteId, message: `Successfully updated project note ${noteId}` };
      }],
      ['autotask_get_company_note', async (a) => {
        const r = await s.getCompanyNote(a.companyId, a.noteId); return { result: r, message: 'Company note retrieved successfully' };
      }],
      ['autotask_search_company_notes', async (a) => {
        const r = await s.searchCompanyNotes(a.companyId, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} company notes` };
      }],
      ['autotask_create_company_note', async (a) => {
        const id = await s.createCompanyNote(a.companyId, { title: a.title, description: a.description, actionType: a.actionType });
        return { result: id, message: `Successfully created company note with ID: ${id}` };
      }],

      // Attachments
      ['autotask_get_ticket_attachment', async (a) => {
        const r = await s.getTicketAttachment(a.ticketId, a.attachmentId, {
          includeData: a.includeData,
          maxInlineBase64Bytes: a.maxInlineBase64Bytes,
        });
        if (!r) return { result: null, message: `No ticket attachment found with ID ${a.attachmentId} on ticket ${a.ticketId}` };
        const message = r.dataOmittedReason
          ? `Ticket attachment retrieved (data omitted: oversized for inline transport)`
          : 'Ticket attachment retrieved successfully';
        return { result: r, message };
      }],
      ['autotask_search_ticket_attachments', async (a) => {
        const r = await s.searchTicketAttachments(a.ticketId, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} ticket attachments` };
      }],
      ['autotask_get_ticket_note_attachment', async (a) => {
        const r = await s.getTicketNoteAttachment(a.ticketNoteId, a.attachmentId, {
          includeData: a.includeData,
          maxInlineBase64Bytes: a.maxInlineBase64Bytes,
        });
        if (!r) return { result: null, message: `No ticket note attachment found with ID ${a.attachmentId} on note ${a.ticketNoteId}` };
        const message = r.dataOmittedReason
          ? `Ticket note attachment retrieved (data omitted: oversized for inline transport)`
          : 'Ticket note attachment retrieved successfully';
        return { result: r, message };
      }],
      ['autotask_search_ticket_note_attachments', async (a) => {
        const r = await s.searchTicketNoteAttachments(a.ticketNoteId, { pageSize: a.pageSize }); return { result: r, message: `Found ${r.length} ticket note attachments` };
      }],
      ['autotask_create_ticket_attachment', async (a) => {
        // Never log `data` (base64 file bytes) — can be large / contain PII.
        const decodedBytes = typeof a.data === 'string'
          ? Buffer.from(a.data, 'base64').length
          : 0;
        this.logger.info(
          `autotask_create_ticket_attachment invoked: ticketId=${a.ticketId} title="${a.title}" bytes=${decodedBytes}`
        );
        const id = await s.createTicketAttachment(a.ticketId, {
          title: a.title,
          fullPath: a.fullPath || a.title,
          data: a.data,
          contentType: a.contentType,
          publish: a.publish ?? 1
        });
        return { result: id, message: `Successfully created ticket attachment with ID: ${id}` };
      }],

      ['autotask_delete_ticket_attachment', async (a) => {
        await s.deleteTicketAttachment(a.ticketId, a.attachmentId);
        return { result: a.attachmentId, message: `Successfully deleted ticket attachment ${a.attachmentId}` };
      }],

      // Expense Reports
      ['autotask_get_expense_report', async (a) => {
        const r = await s.getExpenseReport(a.reportId); return { result: r, message: 'Expense report retrieved successfully' };
      }],
      ['autotask_search_expense_reports', async (a) => {
        const r = await s.searchExpenseReports({ submitterId: a.submitterId, status: a.status, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} expense reports` };
      }],
      ['autotask_create_expense_report', async (a) => {
        const id = await s.createExpenseReport({ name: a.name, description: a.description, submitterID: a.submitterId, weekEnding: a.weekEndingDate || a.weekEnding });
        return { result: id, message: `Successfully created expense report with ID: ${id}` };
      }],

      // Expense Items
      ['autotask_create_expense_item', async (a) => {
        const id = await s.createExpenseItem({ expenseReportID: a.expenseReportId, description: a.description, expenseDate: a.expenseDate, expenseCategory: a.expenseCategory, expenseCurrencyExpenseAmount: a.amount, companyID: a.companyId ?? 0, haveReceipt: a.haveReceipt ?? false, isBillableToCompany: a.isBillableToCompany ?? false, isReimbursable: a.isReimbursable ?? true, paymentType: a.paymentType ?? 10 });
        return { result: id, message: `Successfully created expense item with ID: ${id}` };
      }],

      // Quotes
      ['autotask_get_quote', async (a) => {
        const r = await s.getQuote(a.quoteId); return { result: r, message: 'Quote retrieved successfully' };
      }],
      ['autotask_search_quotes', async (a) => {
        const r = await s.searchQuotes({ companyId: a.companyId, contactId: a.contactId, opportunityId: a.opportunityId, searchTerm: a.searchTerm, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} quotes` };
      }],
      ['autotask_create_quote', async (a) => {
        // Elicit company if not provided. WYREAI-373: `a.companyId === undefined`
        // and `companyId !== null` (elicitCompanyId's own "not resolved" sentinel),
        // not truthy checks — WYRE Technology's company id (0) is a real value
        // both here and in whatever the user picks from the elicitation dialog.
        if (a.companyId === undefined && this.mcpServer) {
          try {
            const companyId = await this.elicitCompanyId();
            if (companyId !== null) a = { ...a, companyId: companyId };
          } catch { /* proceed without company */ }
        }

        // Elicit opportunity if not provided but company is known
        if (!a.opportunityId && a.companyId !== undefined && this.mcpServer) {
          try {
            const opps = await s.searchOpportunities({ companyId: a.companyId });
            if (opps.length > 0) {
              const options: PicklistValue[] = opps
                .filter(o => o.id != null)
                .map(o => ({
                  value: String(o.id),
                  label: o.title || `Opportunity #${o.id}`,
                }));
              const selected = await this.elicitSelection(
                `Found ${opps.length} opportunities for this company. Which one should the quote be attached to?`,
                'opportunityId',
                options
              );
              if (selected) a = { ...a, opportunityId: Number(selected) };
            }
          } catch { /* proceed without opportunity */ }
        }

        const id = await s.createQuote({ name: a.name, description: a.description, companyID: a.companyId, contactID: a.contactId, opportunityID: a.opportunityId, effectiveDate: a.effectiveDate, expirationDate: a.expirationDate });
        return { result: id, message: `Successfully created quote with ID: ${id}` };
      }],

      // Opportunities
      ['autotask_get_opportunity', async (a) => {
        const r = await s.getOpportunity(a.opportunityId); return { result: r, message: 'Opportunity retrieved successfully' };
      }],
      ['autotask_search_opportunities', async (a) => {
        const r = await s.searchOpportunities({ companyId: a.companyId, searchTerm: a.searchTerm, status: a.status, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} opportunities` };
      }],
      ['autotask_create_opportunity', async (a) => {
        const id = await s.createOpportunity({ title: a.title, companyID: a.companyId, ownerResourceID: a.ownerResourceId, status: a.status, stage: a.stage, projectedCloseDate: a.projectedCloseDate, startDate: a.startDate, probability: a.probability ?? 50, amount: a.amount ?? 0, cost: a.cost ?? 0, useQuoteTotals: a.useQuoteTotals ?? true, totalAmountMonths: a.totalAmountMonths, contactID: a.contactId, description: a.description, opportunityCategoryID: a.opportunityCategoryID });
        return { result: id, message: `Successfully created opportunity with ID: ${id}` };
      }],
      ['autotask_update_opportunity', async (a) => {
        // create_opportunity advertises ownerResourceId/contactId, so accept
        // those spellings here too rather than silently dropping them.
        const args: Record<string, any> = {
          ...a,
          ownerResourceID: a.ownerResourceID ?? a.ownerResourceId,
          contactID: a.contactID ?? a.contactId,
        };
        const updates: Record<string, any> = {};
        // !== undefined, not truthy: status 0 (Not Ready To Buy), probability 0
        // and a zeroed revenue line are all real values.
        for (const key of OPPORTUNITY_WRITABLE_FIELDS) {
          if (args[key] !== undefined) updates[key] = args[key];
        }
        if (Object.keys(updates).length === 0) {
          throw new Error(
            `autotask_update_opportunity: no updatable fields provided. Accepted fields: ${OPPORTUNITY_WRITABLE_FIELDS.join(', ')}`
          );
        }
        await s.updateOpportunity(a.opportunityId, updates);
        return { result: undefined, message: `Successfully updated opportunity ID: ${a.opportunityId}` };
      }],

      // Products
      ['autotask_get_product', async (a) => {
        const r = await s.getProduct(a.productId); return { result: r, message: 'Product retrieved successfully' };
      }],
      ['autotask_search_products', async (a) => {
        const r = await s.searchProducts({ searchTerm: a.searchTerm, isActive: a.isActive, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} products` };
      }],

      // Services
      ['autotask_get_service', async (a) => {
        const r = await s.getService(a.serviceId); return { result: r, message: 'Service retrieved successfully' };
      }],
      ['autotask_search_services', async (a) => {
        const r = await s.searchServices({ searchTerm: a.searchTerm, isActive: a.isActive, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} services` };
      }],

      // Service Bundles
      ['autotask_get_service_bundle', async (a) => {
        const r = await s.getServiceBundle(a.serviceBundleId); return { result: r, message: 'Service bundle retrieved successfully' };
      }],
      ['autotask_search_service_bundles', async (a) => {
        const r = await s.searchServiceBundles({ searchTerm: a.searchTerm, isActive: a.isActive, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} service bundles` };
      }],

      // Quote Items
      ['autotask_get_quote_item', async (a) => {
        const r = await s.getQuoteItem(a.quoteItemId); return { result: r, message: 'Quote item retrieved successfully' };
      }],
      ['autotask_search_quote_items', async (a) => {
        const r = await s.searchQuoteItems({ quoteId: a.quoteId, searchTerm: a.searchTerm, pageSize: a.pageSize });
        return { result: r, message: `Found ${r.length} quote items` };
      }],
      ['autotask_create_quote_item', async (a) => {
        // Elicit service/product selection when no ID is provided but name is available
        if (!a.serviceID && !a.productID && !a.serviceBundleID && a.name && this.mcpServer) {
          try {
            const itemChoice = await this.elicitItemSelection(a.name);
            if (itemChoice) a = { ...a, ...itemChoice };
          } catch { /* proceed as cost-type item */ }
        }

        const id = await s.createQuoteItem({ quoteID: a.quoteId, name: a.name, description: a.description, quantity: a.quantity, unitPrice: a.unitPrice, unitCost: a.unitCost, unitDiscount: a.unitDiscount, lineDiscount: a.lineDiscount, percentageDiscount: a.percentageDiscount, isOptional: a.isOptional, serviceID: a.serviceID, productID: a.productID, serviceBundleID: a.serviceBundleID, sortOrderID: a.sortOrderID, quoteItemType: a.quoteItemType, periodType: a.periodType });
        return { result: id, message: `Successfully created quote item with ID: ${id}` };
      }],
      ['autotask_update_quote_item', async (a) => {
        await s.updateQuoteItem(a.quoteItemId, { quantity: a.quantity, unitPrice: a.unitPrice, unitDiscount: a.unitDiscount, lineDiscount: a.lineDiscount, percentageDiscount: a.percentageDiscount, isOptional: a.isOptional, sortOrderID: a.sortOrderID });
        return { result: true, message: `Quote item ${a.quoteItemId} updated successfully` };
      }],
      ['autotask_delete_quote_item', async (a) => {
        await s.deleteQuoteItem(a.quoteId, a.quoteItemId); return { result: true, message: `Quote item ${a.quoteItemId} deleted successfully` };
      }],
      // Picklist tools
      ['autotask_list_queues', async () => {
        const queues = await this.picklistCache.getQueues();
        return { result: queues.map(q => ({ id: q.value, name: q.label, isActive: q.isActive })), message: `Found ${queues.length} queues` };
      }],
      ['autotask_list_ticket_statuses', async () => {
        const statuses = await this.picklistCache.getTicketStatuses();
        return { result: statuses.map(s => ({ id: s.value, name: s.label, isActive: s.isActive })), message: `Found ${statuses.length} ticket statuses` };
      }],
      ['autotask_list_ticket_priorities', async () => {
        const priorities = await this.picklistCache.getTicketPriorities();
        return { result: priorities.map(p => ({ id: p.value, name: p.label, isActive: p.isActive })), message: `Found ${priorities.length} ticket priorities` };
      }],
      ['autotask_get_field_info', async (a) => {
        // LLMs commonly pass `entity`/`field` instead of `entityType`/`fieldName`
        // (our own picklist error hints phrase it as "entity X and field Y"),
        // so accept those as aliases rather than crashing on undefined.
        const rawEntityType: unknown = a.entityType ?? a.entity;
        const rawFieldName: unknown = a.fieldName ?? a.field;
        if (typeof rawEntityType !== 'string' || rawEntityType.length === 0) {
          throw new Error('entityType is required — e.g. { "entityType": "Tickets" } or { "entityType": "TicketNotes", "fieldName": "noteType" }');
        }
        // Normalize common entity type aliases to correct Autotask REST API names
        const entityAliases: Record<string, string> = {
          'tasks': 'ProjectTasks',
          'task': 'ProjectTasks',
          'projecttask': 'ProjectTasks',
          'ticketnotes': 'TicketNotes',
          'projectnotes': 'ProjectNotes',
          'companynotes': 'CompanyNotes',
        };
        const entityType = entityAliases[rawEntityType.toLowerCase()] || rawEntityType;
        const fields = await this.picklistCache.getFields(entityType);
        if (typeof rawFieldName === 'string' && rawFieldName.length > 0) {
          const field = fields.find(f => f.name?.toLowerCase() === rawFieldName.toLowerCase());
          return { result: field || null, message: field ? `Field info for ${rawEntityType}.${rawFieldName}` : `Field '${rawFieldName}' not found on ${rawEntityType}` };
        }
        const summary = fields.map(f => ({ name: f.name, dataType: f.dataType, isRequired: f.isRequired, isPickList: f.isPickList, isQueryable: f.isQueryable, picklistValueCount: f.picklistValues?.length || 0 }));
        return { result: summary, message: `Found ${fields.length} fields for ${rawEntityType}` };
      }],

      // Billing Items (Approve and Post workflow)
      ['autotask_search_billing_items', async (a) => {
        const r = await s.searchBillingItems({
          companyId: a.companyId,
          ticketId: a.ticketId,
          projectId: a.projectId,
          contractId: a.contractId,
          invoiceId: a.invoiceId,
          isInvoiced: a.isInvoiced,
          dateFrom: a.dateFrom,
          dateTo: a.dateTo,
          postedAfter: a.postedAfter,
          postedBefore: a.postedBefore,
          page: a.page,
          pageSize: a.pageSize
        } as any);
        return { result: r, message: `Found ${r.length} billing items` };
      }],
      ['autotask_get_billing_item', async (a) => {
        const r = await s.getBillingItem(a.billingItemId);
        return { result: r, message: 'Billing item retrieved successfully' };
      }],

      // Billing Item Approval Levels
      ['autotask_search_billing_item_approval_levels', async (a) => {
        const r = await s.searchBillingItemApprovalLevels({
          timeEntryId: a.timeEntryId,
          approvalResourceId: a.approvalResourceId,
          approvalLevel: a.approvalLevel,
          approvedAfter: a.approvedAfter,
          approvedBefore: a.approvedBefore,
          page: a.page,
          pageSize: a.pageSize
        } as any);
        return { result: r, message: `Found ${r.length} billing item approval levels` };
      }],

      // Time Entries
      ['autotask_search_time_entries', async (a) => {
        // projectId was advertised until #277. Silently ignoring it would return
        // every time entry looking like a filtered result, so reject it instead.
        if (a.projectId !== undefined) {
          throw new Error(`Autotask time entries have no project field, so they cannot be filtered by project. Call autotask_search_tasks with projectID ${a.projectId}, then search time entries by the taskId values it returns.`);
        }
        const r = await s.searchTimeEntries({
          resourceId: a.resourceId,
          ticketId: a.ticketId,
          taskId: a.taskId,
          approvalStatus: a.approvalStatus,
          billable: a.billable,
          dateWorkedAfter: a.dateWorkedAfter,
          dateWorkedBefore: a.dateWorkedBefore,
          page: a.page,
          pageSize: a.pageSize
        } as any);
        return { result: r, message: `Found ${r.length} time entries` };
      }],

      // Meta-tools for progressive discovery
      ['autotask_list_categories', async () => {
        const categories = Object.entries(TOOL_CATEGORIES).map(([name, cat]) => ({
          name,
          description: cat.description,
          toolCount: cat.tools.length,
        }));
        return { result: categories, message: `Found ${categories.length} tool categories with ${Object.values(TOOL_CATEGORIES).reduce((sum, c) => sum + c.tools.length, 0)} total tools` };
      }],
      ['autotask_list_category_tools', async (a) => {
        const categoryName: string | undefined = a.category;
        const query: string | undefined = typeof a.query === 'string' && a.query.trim() ? a.query.trim() : undefined;

        if (categoryName !== undefined && !TOOL_CATEGORIES[categoryName]) {
          const available = Object.keys(TOOL_CATEGORIES).join(', ');
          throw new Error(`Unknown category "${categoryName}". Available: ${available}`);
        }

        // Category only (no query): same as before — full tool list for that category.
        if (categoryName && !query) {
          const category = TOOL_CATEGORIES[categoryName];
          const tools = TOOL_DEFINITIONS.filter(t => category.tools.includes(t.name));
          return { result: tools, message: `Found ${tools.length} tools in "${categoryName}" category` };
        }

        // Neither category nor query: point the caller at autotask_list_categories.
        if (!categoryName && !query) {
          throw new Error('Provide a "category" name or a search "query". Call autotask_list_categories first to see available categories, or pass a query (e.g. { query: "ticket note" }) to search tool names and descriptions across all categories.');
        }

        // Query present (optionally scoped to a category): keyword search, ranked.
        const rawLimit = a.limit;
        const limit = Number.isFinite(rawLimit)
          ? Math.min(SEARCH_MAX_LIMIT, Math.max(1, Math.trunc(rawLimit)))
          : SEARCH_DEFAULT_LIMIT;

        const candidates = categoryName
          ? TOOL_DEFINITIONS.filter(t => TOOL_CATEGORIES[categoryName].tools.includes(t.name))
          : TOOL_DEFINITIONS.filter(t => !META_TOOL_NAMES.has(t.name));

        const queryTokens = tokenizeQuery(query!);
        const results = candidates
          .map(tool => ({ tool, score: scoreToolMatch(tool, queryTokens) }))
          .filter(x => x.score > 0)
          .sort((x, y) => y.score - x.score || x.tool.name.localeCompare(y.tool.name))
          .slice(0, limit)
          .map(x => ({ ...x.tool, category: categoryName || categoryForTool(x.tool.name) || 'unknown' }));

        const scopeSuffix = categoryName ? ` in "${categoryName}"` : '';
        return {
          result: results,
          message: results.length
            ? `Found ${results.length} tool(s) matching "${query}"${scopeSuffix}`
            : `No tools matched "${query}"${scopeSuffix}`
        };
      }],
      ['autotask_execute_tool', async (a) => {
        const toolName = a.toolName;
        const toolArgs = this.correctReadArguments(toolName, a.arguments || {});
        const handler = this.getDispatchTable().get(toolName);
        if (!handler) throw new Error(`Unknown tool: ${toolName}`);
        // Prevent recursive meta-tool calls
        if (toolName === 'autotask_execute_tool') throw new Error('Cannot recursively execute autotask_execute_tool');
        // callTool only validated execute_tool's own arguments; the target
        // tool's arguments must be checked here, before its handler runs.
        this.assertValidArguments(toolName, toolArgs);
        // Nested calls get the same companyID alias normalization and
        // not-found handling as direct calls.
        const nestedArgs = normalizeCompanyIdAlias(toolArgs);
        const nested = await handler(nestedArgs);
        const notFoundMsg = this.buildNotFoundMessage(toolName, nestedArgs, nested.result);
        if (notFoundMsg) throw new Error(notFoundMsg);
        return { ...nested, message: this.withSearchNotes(nested.message, nested.result, this.describeSearch(toolName, nestedArgs, nested.result)) };
      }],

      // Intent-based router
      ['autotask_router', async (a) => {
        const rawIntent = a.intent || '';
        const suggestion = await this.routeIntent(rawIntent);
        return { result: suggestion, message: `Suggested tool: ${suggestion.suggestedTool}` };
      }],
    ]);
  }

  /**
   * Build a human-readable "not found" error message for a single-record tool.
   * Returns null if the record was found. An empty search is an answer, not an
   * error: see describeSearch.
   */
  private buildNotFoundMessage(name: string, args: Record<string, any>, result: any): string | null {
    // Single-entity "get" tools: result is null/undefined
    const isGetTool = name.startsWith('autotask_get_');
    if (isGetTool && (result === null || result === undefined)) {
      const entityLabel = name
        .replace('autotask_get_', '')
        .replace(/_/g, ' ');
      // Try to identify the ID arg used
      const idArg = Object.entries(args).find(([k]) =>
        /id$/i.test(k)
      );
      const idInfo = idArg ? ` with ${idArg[0]} ${idArg[1]}` : '';
      return `No ${entityLabel} found${idInfo}. Verify the ID is correct.`;
    }

    return null;
  }

  private withSearchNotes(message: string, result: any, notes: string): string {
    if (!notes) return message;
    return result.length === 0 ? notes : `${message}. ${notes}`;
  }

  /** The page size a search really used, or undefined if the tool has none. */
  private effectivePageSize(name: string, args: Record<string, any>): number | undefined {
    const properties = TOOL_DEFINITIONS.find(t => t.name === name)?.inputSchema.properties as Record<string, any> | undefined;
    if (!properties?.pageSize) return undefined;
    const fallback = name === 'autotask_search_ticket_charges' && !args.ticketId ? 10 : 25;
    return Math.min(Math.max(1, Number(args.pageSize) || fallback), properties.pageSize.maximum ?? Infinity);
  }

  /**
   * What a caller needs to know about a search beyond its rows: that it found
   * nothing, that there may be more, or that completed tickets were left out.
   * Returns '' when there is nothing to add, and for tools that are not searches.
   */
  private describeSearch(name: string, args: Record<string, any>, result: any): string {
    if (!name.startsWith('autotask_search_') || !Array.isArray(result)) return '';
    const notes: string[] = [];
    const page = Math.max(1, Math.floor(Number(args.page)) || 1);

    if (result.length === 0) {
      const entityLabel = name.replace('autotask_search_', '').replace(/_/g, ' ');
      const criteria = Object.entries(args)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
        .join(', ');
      notes.push(page > 1
        ? `Nothing on page ${page}. Check page 1 if you haven't.`
        : `No ${entityLabel} found matching search criteria${criteria ? `: ${criteria}` : ''}. Autotask returned zero results. Do not guess or fabricate data. If you expected some, the account may not be allowed to see them.`);
    }

    const pageSize = this.effectivePageSize(name, args);
    if (pageSize !== undefined && result.length >= pageSize) {
      const hasPage = 'page' in (TOOL_DEFINITIONS.find(t => t.name === name)?.inputSchema.properties ?? {});
      notes.push(`There may be more than these ${result.length}, which are the lowest IDs, usually the oldest. ${hasPage ? `Use page:${page + 1}, a larger pageSize or a narrower search.` : 'Use a larger pageSize or a narrower search.'}`);
    }

    if (name === 'autotask_search_tickets' && args.status === undefined && !isTicketNumber(args.searchTerm)) {
      notes.push('Completed tickets are not included. Search again with status 5 for those.');
    }
    return notes.join(' ');
  }

  /** Accept either spelling of an ID argument (ticketId, ticketID) on read-only tools. */
  private correctReadArguments(name: string, args: Record<string, any>): Record<string, any> {
    const def = TOOL_DEFINITIONS.find(t => t.name === name);
    if (def?.annotations?.readOnlyHint !== true || !args || typeof args !== 'object' || Array.isArray(args)) return args;
    return correctIdCase(def.inputSchema, args);
  }

  /**
   * Throw if `args` do not satisfy the tool's inputSchema (missing required
   * parameters, unknown parameter names). Tools without a definition are left
   * to the caller's own unknown-tool error.
   */
  private assertValidArguments(name: string, args: Record<string, any>): void {
    const def = TOOL_DEFINITIONS.find(t => t.name === name);
    if (!def) return;
    const tolerated = [...(TOLERATED_DEPRECATED_ARGS[name] ?? []), ...(TOLERATED_UNDOCUMENTED_ARGS[name] ?? [])];
    let checked = args;
    if ('companyID' in def.inputSchema.properties) {
      // companyID / companyId / CompanyID are interchangeable on input
      // (normalizeCompanyIdAlias), so any of them satisfies a required companyID.
      tolerated.push('companyId', 'CompanyID');
      checked = normalizeCompanyIdAlias(args);
    }
    const message = validateToolArguments(name, def.inputSchema, checked, {
      tolerated,
      aliases: ARG_ALIASES[name] ?? {},
      handlerChecked: HANDLER_CHECKED_REQUIRED[name] ?? [],
    });
    if (message) throw new Error(message);
  }

  /**
   * Call a tool with the given arguments
   */
  async callTool(name: string, sentArgs: Record<string, any>): Promise<McpToolResult> {
    const rawArgs = this.correctReadArguments(name, sentArgs);
    // WYREAI-372: schemas now advertise the single canonical `companyID`
    // spelling, but callers on the old `companyId`/`CompanyID` casing must
    // keep working during the transition. Normalize once, here, rather than
    // at each of the ~20 individual read sites across this file — every
    // handler below can keep reading whichever key it already used.
    const args = normalizeCompanyIdAlias(rawArgs);
    this.logger.debug(`Calling tool: ${name}`, args);

    try {
      const handler = this.getDispatchTable().get(name);
      if (!handler) throw new Error(`Unknown tool: ${name}`);
      this.assertValidArguments(name, rawArgs);

      // autotask_execute_tool returns its inner handler's result unchanged, so
      // the untrusted-content decision must follow the tool that actually ran
      // (ATM-022). Marking happens once, here, never inside the dispatch.
      const markName = name === 'autotask_execute_tool' && typeof args.toolName === 'string'
        ? args.toolName
        : name;

      const { result, message: baseMessage } = await handler(args);
      const searchNotes = this.describeSearch(name, args, result);
      const message = this.withSearchNotes(baseMessage, result, searchNotes);

      // Confirmation-card previews: the card travels in result _meta
      // (itsl/card), never structuredContent; the model gets a plain-text summary that
      // ends by telling it to ask before creating. Names and titles in the text
      // come from Autotask, so it is wrapped like any other free text.
      if (PREVIEW_TOOLS.has(name)) {
        const draft = result as ConfirmDraft;
        this.logger.debug(`Successfully executed tool: ${name}`);
        return withCardModelNote({
          content: [{ type: 'text', text: markUntrustedContent(markName, formatPreviewText(draft)) }],
          _meta: buildCardMeta(draft._card, {
            companyID: draft.args.companyID,
            ticketID: draft.args.ticketID,
            resourceID: draft.args.resourceID,
          }),
        });
      }

      // A record that isn't there is an error; a search that finds nothing is not.
      const notFoundMsg = this.buildNotFoundMessage(name, args, result);
      if (notFoundMsg) {
        this.logger.debug(`Not-found result for ${name}: ${notFoundMsg}`);
        return errorToolResult({ error: notFoundMsg, tool: name });
      }

      // Format and enhance response
      let responseText: string;
      if (COMPACT_SEARCH_TOOLS.has(name) && Array.isArray(result) && result.length > 0) {
        const entityType = detectEntityType(name);
        if (entityType) {
          const compact = formatCompactResponse(result, entityType, {
            page: args.page,
            pageSize: this.effectivePageSize(name, args),
            notes: searchNotes,
          });
          compact.items = await this.enhanceItems(compact.items);
          responseText = JSON.stringify(compact);
        } else {
          const enhanced = await this.enhanceItems(result);
          responseText = JSON.stringify({ message, data: enhanced });
        }
      } else if (Array.isArray(result)) {
        const enhanced = await this.enhanceItems(result);
        responseText = JSON.stringify({ message, data: enhanced });
      } else if (markName === 'autotask_update_configuration_item' || markName === 'autotask_update_contact'
        || markName === 'autotask_update_contract_milestone') {
        // A before/after report: nothing to name, so skip the company/resource enrichment.
        responseText = JSON.stringify({ message, data: result });
      } else if (result && typeof result === 'object' && !Array.isArray(result)) {
        const enhanced = await this.enhanceItems([result]);
        const data = enhanced[0] || result;
        // MCP Apps: attach the normalized card payload the ui:// ticket card
        // renders from. Best-effort — a null card just means no UI surface.
        if (name === 'autotask_get_ticket_details') {
          // WYREAI-527: the model only sees `content`, so the text must carry the ticket itself (description, linked CI,
          // dates, people, notes), whether or not a card could be built.
          // Notes are fetched once here and shared with the card.
          const recentNotes: RecentTicketNotes = typeof data.id === 'number'
            ? await fetchRecentTicketNotes(data.id, this.autotaskService, this.logger)
            : { notes: [] };
          const card = await buildTicketCard(data, this.picklistCache, this.autotaskService, this.logger, recentNotes);
          if (card) data._card = card;
          this.logger.debug(`Successfully executed tool: ${name}`);
          const webBase = await resolveWebBase(this.autotaskService);
          return withCardModelNote({
            // IT Simply fork: the text carries the full ticket (upstream's WYREAI-527 format), wrapped in the
            // untrusted-content marker so the model sees client-authored text flagged as data.
            content: [{ type: 'text', text: markUntrustedContent(markName, formatTicketDetailsText(data, card, recentNotes)) }],
            _meta: buildCardMeta(card, { id: data.id, companyID: data.companyID }),
          }, webBase);
        }
        this.logger.debug(`Successfully executed tool: ${name}`);
        responseText = JSON.stringify({ message, data });
      } else {
        responseText = JSON.stringify({ message, data: result });
      }

      this.logger.debug(`Successfully executed tool: ${name}`);
      // Marks results carrying text written outside this organisation - client
      // email lands in ticket descriptions and notes verbatim. No-op for tools
      // that return only IDs, enums and timestamps. See untrusted-content.ts.
      return {
        content: [{ type: 'text', text: markUntrustedContent(markName, responseText) }],
      };

    } catch (error) {
      // The change went in; Autotask just gave no ID for it. Reporting an error
      // here invites a second attempt, which would apply it twice.
      if (error instanceof AutotaskAcceptedWithoutIdError) {
        this.logger.info(`${name}: accepted by Autotask, no ID returned`);
        return { content: [{ type: 'text', text: JSON.stringify({ message: error.message, data: null }) }] };
      }
      // Refused until the person confirms. An error, so it cannot pass for a write; it
      // quotes what Autotask holds, so it is marked like any other result.
      if (error instanceof NotConfirmedError) {
        const inner = name === 'autotask_execute_tool' ? String(args.toolName) : name;
        const text = JSON.stringify({ error: error.message, ...error.details, tool: inner });
        return { content: [{ type: 'text', text: markUntrustedContent(inner, text) }], isError: true };
      }
      this.logger.error(`Tool execution failed for ${name}:`, error);
      if (error instanceof AutotaskUnknownOutcomeError) {
        return errorToolResult({ error: error.message, uncertain: true, tool: name });
      }
      // Surface rate-limit errors with a typed envelope so LLM clients can
      // distinguish them from generic failures and stop retrying. Issue #91.
      if (error instanceof AutotaskRateLimitError) {
        return errorToolResult({
          error_type: 'rate_limited',
          error: error.message,
          retry_after_seconds: error.retryAfterSeconds,
          tool: name,
          // Belt-and-suspenders for LLM clients that don't parse error_type.
          instruction: 'Do not retry this call. Ask the user to narrow the query (e.g. filter by date range, company, or ticket ID) before issuing another Autotask request.',
        });
      }
      return errorToolResult({
        error: error instanceof Error ? error.message : 'Unknown error',
        tool: name,
      });
    }
  }
}

/** Configuration item fields surfaced on a ticket's `configurationItem`. */
const LINKED_CI_FIELDS = [
  'referenceTitle',
  'referenceNumber',
  'serialNumber',
  'configurationItemName',
  'configurationItemType',
  'productID',
  'companyID',
  'isActive',
] as const;

function formatContact(data: Record<string, any>): string {
  const c = data.contact as Record<string, any> | undefined;
  if (!c || !c.name) return `ID ${data.contactID}`;
  const extras = [`ID ${data.contactID}`, c.emailAddress, c.phone].filter(Boolean).join(', ');
  return `${c.name} (${extras})`;
}

/**
 * Model-facing text for autotask_get_ticket_details (WYREAI-527).
 *
 * MCP clients hand the model `content`, not `structuredContent`, so this text
 * has to carry the ticket: a readable header (title, status, priority, queue,
 * company, assignee, dates, linked CI, description, resolution, recent notes)
 * followed by the full ticket record as JSON so no fetched field — including
 * UDFs when fullDetails is true — is hidden from the model. The `_card` UI
 * payload is omitted from the JSON; its useful parts are in the header.
 */
export function formatTicketDetailsText(
  data: Record<string, any>,
  card: TicketCard | null,
  recentNotes: RecentTicketNotes = { notes: card?.notes ?? [] },
): string {
  const notes = recentNotes.notes;
  const lines: string[] = [];
  const id = card?.id ?? data.id;
  const ticketNumber = card?.ticketNumber ?? data.ticketNumber;
  const title = card?.title ?? data.title;
  lines.push(`Ticket ${ticketNumber ?? id ?? '(unknown)'}: ${title ?? '(no title)'}`);
  if (id != null) lines.push(`Ticket ID: ${id}`);

  // Without a card the picklist labels are unresolved, so show the raw IDs.
  const join = (parts: Array<string | undefined>) => parts.filter(Boolean).join(' | ');
  const label = (resolved: string | undefined, raw: unknown) =>
    resolved ?? (raw != null ? `#${raw}` : undefined);
  const status = label(card?.status, data.status);
  const priority = label(card?.priority, data.priority);
  const queue = label(card?.queue, data.queueID);
  const statusLine = join([
    status ? `Status: ${status}` : undefined,
    priority ? `Priority: ${priority}` : undefined,
    queue ? `Queue: ${queue}` : undefined,
  ]);
  if (statusLine) lines.push(statusLine);

  const company = typeof data.company === 'string'
    ? `${data.company}${data.companyID != null ? ` (ID ${data.companyID})` : ''}`
    : data.companyID != null ? `ID ${data.companyID}` : undefined;
  const peopleLine = join([
    company ? `Company: ${company}` : undefined,
    data.contactID != null ? `Contact: ${formatContact(data)}` : undefined,
    typeof data.assignedTo === 'string'
      ? `Assigned to: ${data.assignedTo}`
      : data.assignedResourceID != null ? `Assigned resource ID: ${data.assignedResourceID}` : undefined,
  ]);
  if (peopleLine) lines.push(peopleLine);

  const dateLine = join([
    data.createDate ? `Created: ${data.createDate}` : undefined,
    data.dueDateTime ? `Due: ${data.dueDateTime}` : undefined,
    data.lastActivityDate ? `Last activity: ${data.lastActivityDate}` : undefined,
    data.completedDate ? `Completed: ${data.completedDate}` : undefined,
  ]);
  if (dateLine) lines.push(dateLine);

  if (data.configurationItemID != null) {
    const ci = data.configurationItem as Record<string, any> | undefined;
    const name = ci?.referenceTitle ?? ci?.configurationItemName;
    const extras = join([
      `ID ${data.configurationItemID}`,
      ci?.referenceNumber ? `reference ${ci.referenceNumber}` : undefined,
      ci?.serialNumber ? `serial ${ci.serialNumber}` : undefined,
    ]);
    lines.push(`Configuration item: ${name ? `${name} (${extras})` : extras}`);
  } else {
    lines.push('Configuration item: none linked');
  }

  lines.push('', 'Description:', data.description ? String(data.description) : '(no description)');
  if (data.resolution) lines.push('', 'Resolution:', String(data.resolution));

  const udfs = Array.isArray(data.userDefinedFields)
    ? data.userDefinedFields.filter((u: any) => u && u.name && u.value !== undefined && u.value !== null && String(u.value).trim() !== '')
    : [];
  if (udfs.length > 0) {
    lines.push('', `Custom fields (UDFs, ${udfs.length} with values):`);
    for (const u of udfs) lines.push(`- ${u.name}: ${String(u.value)}`);
  } else {
    lines.push('', 'Custom fields (UDFs): none with values');
  }

  if (notes.length > 0) {
    lines.push('', `Recent notes (${notes.length}, newest Autotask returned):`);
    for (const note of notes) {
      lines.push(`- ${note.title ? `${note.title}: ` : ''}${note.description}`);
    }
  } else if (recentNotes.unavailable) {
    // A failed fetch is not "no notes": say so, with the vendor status.
    const status = recentNotes.unavailable.status;
    lines.push('', `Recent notes: unavailable (the Autotask notes lookup failed${status !== undefined ? ` with HTTP ${status}` : ''}; the ticket may still have notes)`);
  } else {
    lines.push('', 'Recent notes: none');
  }

  const { _card: _omit, ...record } = data;
  lines.push('', 'Full ticket record (JSON):', JSON.stringify(record));
  return lines.join('\n');
}

/**
 * Build a tool-result envelope for an error. Three call sites in callTool()
 * had assembled this shape inline; this helper keeps the JSON envelope
 * consistent so future error fields don't drift between paths.
 */
function errorToolResult(payload: Record<string, unknown>): {
  content: Array<{ type: 'text'; text: string }>;
  isError: true;
} {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: true,
  };
}