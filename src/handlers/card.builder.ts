// Ticket-card payload builder for the MCP Apps (SEP-1865) UI surface.
//
// autotask_get_ticket_details results get a normalized `_card` object attached
// (see tool.handler.ts) that the ui:// ticket card renders from. The card is
// progressive enhancement: every step here is best-effort, and a null return
// simply means the host renders no card while the JSON payload is unchanged.

import { AutotaskService } from '../services/autotask.service.js';
import { PicklistCache } from '../services/picklist.cache.js';
import { Logger } from '../utils/logger.js';
import { UNKNOWN_RESOURCE_NAME } from '../utils/mapping.service.js';
import { vendorStatus } from '../utils/vendor-error.js';
import { safeAutotaskWebBase } from '../utils/web-url.js';
import { ticketUrl } from '../ui-shared/autotask-link.js';

/** Best-effort web base from the service; tolerates services without the method (test doubles). */
export async function resolveWebBase(service: AutotaskService): Promise<string | undefined> {
  try {
    return typeof service?.getWebBase === 'function' ? await service.getWebBase() : undefined;
  } catch {
    return undefined;
  }
}

export const TICKET_CARD_RESOURCE_URI = 'ui://autotask/ticket-card.html';

/** MCP Apps resource MIME (RESOURCE_MIME_TYPE in @modelcontextprotocol/ext-apps). */
export const MCP_APP_RESOURCE_MIME = 'text/html;profile=mcp-app';

/**
 * Tool `_meta` advertising the card. Carries both the canonical flat key
 * (RESOURCE_URI_META_KEY in ext-apps) and the nested form ext-apps'
 * registerAppTool emits, so any MCP Apps host revision finds it.
 */
export const TICKET_CARD_META = {
  'ui/resourceUri': TICKET_CARD_RESOURCE_URI,
  ui: { resourceUri: TICKET_CARD_RESOURCE_URI },
} as const;

/**
 * Hosts that render MCP Apps cards show the card, but the model sees the same
 * data and tends to restate every field as a table underneath it. These notes
 * are appended as a second text item (the cards read the first) to say so.
 * The server cannot tell whether the host renders cards, so the wording is
 * conditional.
 */
export const TICKET_CARD_MODEL_NOTE =
  'Display note: in clients that support MCP Apps cards, this result is also shown to the user as an interactive card with the fields above. If the card is shown, do not restate its fields or put them in a table. Reply with a short summary of what needs attention and anything the card does not make obvious. If the user asks for the details, give them.';

const TICKET_NUMBER = /^T\d{8}\.\d{4}$/;

/**
 * Ticket note variant carrying a server-built link. Card links open in the host's embedded browser, which some
 * device-compliance policies block; a markdown link in the model's reply opens in the default browser. Everything
 * in the Link line is rebuilt here from validated parts: webBase is re-checked (it must already be a bare https
 * Autotask origin) and the id must be a positive safe integer. The ticket number is only named when it matches
 * Autotask's format. No free text from Autotask goes outside the untrusted wrapper.
 */
function ticketNoteWithLink(
  card: { id?: unknown; ticketNumber?: unknown },
  webBase: unknown,
): string | undefined {
  const safe = safeAutotaskWebBase(webBase);
  // safeAutotaskWebBase normalises to a bare origin; reject anything it had to strip (path, query, fragment).
  if (!safe || webBase !== safe) return undefined;
  if (typeof card.id !== 'number' || !Number.isSafeInteger(card.id)) return undefined;
  const url = ticketUrl(safe, card.id);
  if (!url) return undefined;
  const number = typeof card.ticketNumber === 'string' && TICKET_NUMBER.test(card.ticketNumber) ? card.ticketNumber : undefined;
  const text = number ? `the ticket number (e.g. [${number}](${url}))` : 'the ticket number';
  return (
    'Display note: in clients that support MCP Apps cards, this result is also shown to the user as an interactive card with the fields above. ' +
    'If the card is shown, do not restate its fields or put them in a table. ' +
    `Reply with a short summary of what needs attention and anything the card does not make obvious, then give the ticket as a markdown link using ${text} as the link text. ` +
    'If the user asks for the details, give them.\n' +
    `Link: ${url}`
  );
}

export const CONFIRM_CARD_MODEL_NOTE =
  'Display note: in clients that support MCP Apps cards, this preview is also shown to the user as a confirmation card where they can edit the fields and press Confirm. If the card is shown, do not restate its fields or put them in a table, and do not create the record yourself unless the user asks you to. Reply briefly with anything that needs their attention (warnings or errors above). If the user asks for the details, give them.';

/** Result-level `_meta` keys carrying card data to the ui:// iframe. */
export const CARD_META_KEY = 'itsl/card';
export const RECORD_META_KEY = 'itsl/record';

/**
 * Builds the result `_meta` for a card result. Card data travels here, NOT in
 * structuredContent: hosts such as Claude Code show the model structuredContent
 * in place of `content`, which would bypass the untrusted-content wrapper on
 * client-written text. MCP Apps hosts forward the result `_meta` to the iframe.
 *
 * `itsl/record` holds numeric ids ONLY (no free text), so the gateway audit log
 * can still record which record and client a call touched. Non-numeric values
 * are dropped.
 */
export function buildCardMeta(
  card: unknown,
  ids: Record<string, unknown>,
): Record<string, unknown> {
  const record: Record<string, number> = {};
  for (const [k, v] of Object.entries(ids)) {
    if (typeof v === 'number' && Number.isFinite(v)) record[k] = v;
  }
  const meta: Record<string, unknown> = {};
  if (card) meta[CARD_META_KEY] = card;
  if (Object.keys(record).length > 0) meta[RECORD_META_KEY] = record;
  return meta;
}

/**
 * Appends the matching display note as a second content item when the result
 * carries a card (`_meta["itsl/card"]`). Never alters content[0];
 * results without a card are returned untouched. A confirm card is told apart
 * by its `createTool` field.
 */
export function withCardModelNote<
  T extends { content: Array<{ type: 'text'; text: string }>; _meta?: Record<string, unknown> },
>(result: T, webBase?: string): T {
  const card = result._meta?.[CARD_META_KEY] as { createTool?: unknown; id?: unknown; ticketNumber?: unknown } | undefined;
  if (!card || typeof card !== 'object') return result;
  const text = card.createTool ? CONFIRM_CARD_MODEL_NOTE : (ticketNoteWithLink(card, webBase) ?? TICKET_CARD_MODEL_NOTE);
  return { ...result, content: [...result.content, { type: 'text', text }] };
}

/** Mirror of Brand in ui/ticket-card.ts — keep in sync. */
export interface CardBrand {
  name?: string;
  logoUrl?: string;
  primaryColor?: string;
  accentColor?: string;
  bg?: string;
  text?: string;
}

const BRAND_INJECT_MARKER = /<!--\s*BRAND_INJECT[\s\S]*?-->/;

/**
 * Operator branding from MCP_BRAND_* env vars. The card ships neutral (this is
 * a published server); self-hosters brand it without rebuilding by setting
 * these, and a gateway can inject window.__BRAND__ per-org the same way.
 */
export function resolveBrandFromEnv(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): CardBrand {
  const brand: CardBrand = {};
  if (env.MCP_BRAND_NAME) brand.name = env.MCP_BRAND_NAME;
  if (env.MCP_BRAND_LOGO_URL) brand.logoUrl = env.MCP_BRAND_LOGO_URL;
  if (env.MCP_BRAND_PRIMARY_COLOR) brand.primaryColor = env.MCP_BRAND_PRIMARY_COLOR;
  if (env.MCP_BRAND_ACCENT_COLOR) brand.accentColor = env.MCP_BRAND_ACCENT_COLOR;
  if (env.MCP_BRAND_BG) brand.bg = env.MCP_BRAND_BG;
  if (env.MCP_BRAND_TEXT) brand.text = env.MCP_BRAND_TEXT;
  return brand;
}

/**
 * Replace the card's BRAND_INJECT marker with a window.__BRAND__ script.
 * An empty brand returns the HTML unchanged (neutral defaults). "<" is
 * escaped so brand values can never break out of the script element.
 */
export function applyBrandInjection(html: string, brand: CardBrand): string {
  if (Object.keys(brand).length === 0) return html;
  const json = JSON.stringify(brand).replace(/</g, '\\u003c');
  return html.replace(BRAND_INJECT_MARKER, `<script>window.__BRAND__=${json}</script>`);
}

/** Mirror of TicketCard in ui/ticket-card.ts — keep in sync. */
export interface TicketCard {
  id: number;
  ticketNumber: string;
  title: string;
  status?: string;
  priority?: string;
  company?: string;
  assignedTo?: string;
  /** True when the ticket has an assignee (assignedTo may still be unresolved). */
  assigned?: boolean;
  queue?: string;
  createDate?: string;
  dueDateTime?: string;
  estimatedHours?: number;
  notes: Array<{ title?: string; description: string }>;
  noteDefaults?: { noteType: number; publish: number };
}

const CARD_NOTE_LIMIT = 5;
const CARD_NOTE_MAX_LENGTH = 500;

/**
 * Build the renderable card from an (already enhanced) ticket. `ticket` is the
 * enhanceItems output, so `company` / `assignedTo` are resolved name strings
 * when the mapping succeeded.
 */
export async function buildTicketCard(
  ticket: Record<string, any>,
  picklists: PicklistCache,
  service: AutotaskService,
  logger: Logger,
  prefetchedNotes?: RecentTicketNotes,
): Promise<TicketCard | null> {
  if (typeof ticket?.id !== 'number' || !ticket.ticketNumber || !ticket.title) {
    return null;
  }

  const card: TicketCard = {
    id: ticket.id,
    ticketNumber: String(ticket.ticketNumber),
    title: String(ticket.title),
    notes: [],
  };
  if (typeof ticket.company === 'string') card.company = ticket.company;
  // Unassigned (no resource id) is not the same as an assignee whose name we
  // couldn't resolve: `assigned` lets the card say "Unknown" for the latter.
  card.assigned = typeof ticket.assignedResourceID === 'number' && ticket.assignedResourceID > 0;
  if (
    typeof ticket.assignedTo === 'string' &&
    ticket.assignedTo.trim() !== '' &&
    ticket.assignedTo !== UNKNOWN_RESOURCE_NAME
  ) {
    card.assignedTo = ticket.assignedTo;
    card.assigned = true;
  }
  if (ticket.createDate) card.createDate = String(ticket.createDate);
  if (ticket.dueDateTime) card.dueDateTime = String(ticket.dueDateTime);
  if (typeof ticket.estimatedHours === 'number') card.estimatedHours = ticket.estimatedHours;

  // Picklist labels — one cached getFieldInfo('Tickets') behind all three.
  const status = await picklistLabel(picklists, 'Tickets', 'status', ticket.status, logger);
  const priority = await picklistLabel(picklists, 'Tickets', 'priority', ticket.priority, logger);
  const queue = await picklistLabel(picklists, 'Tickets', 'queueID', ticket.queueID, logger);
  if (status) card.status = status;
  if (priority) card.priority = priority;
  if (queue) card.queue = queue;

  // Recent notes give the card (and its add-note round-trip) visible context.
  // A caller that already fetched them (the ticket-detail handler) passes
  // them in so the notes are requested once.
  card.notes = (prefetchedNotes ?? await fetchRecentTicketNotes(ticket.id, service, logger)).notes;

  const noteDefaults = await resolveNoteDefaults(picklists, logger);
  if (noteDefaults) card.noteDefaults = noteDefaults;

  return card;
}

/**
 * Result of a recent-notes fetch. `unavailable` means the fetch failed, which
 * is not the same as a ticket with no notes. `status` is the vendor HTTP
 * status when the error carried one.
 */
export interface RecentTicketNotes {
  notes: TicketCard['notes'];
  unavailable?: { status?: number };
}

/**
 * The ticket's most recent notes, trimmed for display. Best-effort: a failed
 * fetch never throws. It logs a warning and returns `unavailable` so callers
 * can say the notes couldn't be read rather than "none" (WYREAI-527).
 */
export async function fetchRecentTicketNotes(
  ticketId: number,
  service: AutotaskService,
  logger: Logger,
): Promise<RecentTicketNotes> {
  try {
    const notes = await service.searchTicketNotes(ticketId, { pageSize: CARD_NOTE_LIMIT });
    return {
      notes: notes.slice(0, CARD_NOTE_LIMIT).map((n) => {
        const note: TicketCard['notes'][number] = {
          description: String(n.description ?? '').slice(0, CARD_NOTE_MAX_LENGTH),
        };
        if (n.title) note.title = String(n.title);
        return note;
      }),
    };
  } catch (error) {
    const status = vendorStatus(error);
    logger.warn(
      `Ticket ${ticketId} notes lookup failed${status !== undefined ? ` (HTTP ${status})` : ''}; returning the ticket without notes`,
    );
    return { notes: [], unavailable: status !== undefined ? { status } : {} };
  }
}

async function picklistLabel(
  picklists: PicklistCache,
  entity: string,
  fieldName: string,
  value: unknown,
  logger: Logger,
): Promise<string | undefined> {
  if (value == null) return undefined;
  try {
    const values = await picklists.getPicklistValues(entity, fieldName);
    return values.find((v) => String(v.value) === String(value))?.label ?? `#${value}`;
  } catch (error) {
    logger.debug(`Ticket card: picklist lookup failed for ${entity}.${fieldName}`, error);
    return undefined;
  }
}

/**
 * Resolve tenant-safe defaults for the card's "Add note" button.
 * autotask_create_ticket_note requires noteType + publish picklist IDs, which
 * are tenant-specific — the card must never guess them.
 *
 * publish controls client-portal visibility, so only an explicitly
 * internal-labeled value is acceptable as a default. No internal option →
 * no noteDefaults → the card renders read-only. Fail-safe by construction.
 */
async function resolveNoteDefaults(
  picklists: PicklistCache,
  logger: Logger,
): Promise<{ noteType: number; publish: number } | undefined> {
  try {
    const [noteTypes, publishValues] = await Promise.all([
      picklists.getPicklistValues('TicketNotes', 'noteType'),
      picklists.getPicklistValues('TicketNotes', 'publish'),
    ]);

    const noteType =
      noteTypes.find((v) => /task note|general|note/i.test(v.label)) ?? noteTypes[0];
    const publish = publishValues.find((v) => /internal/i.test(v.label));
    if (!noteType || !publish) return undefined;

    const noteTypeId = parseInt(noteType.value, 10);
    const publishId = parseInt(publish.value, 10);
    if (!Number.isFinite(noteTypeId) || !Number.isFinite(publishId)) return undefined;

    return { noteType: noteTypeId, publish: publishId };
  } catch (error) {
    logger.debug('Ticket card: note-default resolution failed, card renders read-only', error);
    return undefined;
  }
}
