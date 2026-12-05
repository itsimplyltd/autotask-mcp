/**
 * "Open in Autotask" link helpers shared by the ticket and confirm cards.
 * Pure (no DOM) so jest can import it and the vite UI build can bundle it.
 */

/** The ticket detail URL, or null unless webBase is present and id is a positive integer. */
export function ticketUrl(webBase: string | undefined, id: unknown): string | null {
  if (!webBase || typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null;
  return `${webBase.replace(/\/+$/, '')}/Mvc/ServiceDesk/TicketDetail.mvc?workspace=False&ticketId=${id}`;
}
