/**
 * Date formatting for the ticket card. Pure (no DOM) so jest can import it and
 * the vite UI build can bundle it. The year is shown only when the date is not
 * in the current year, so "14 Mar, 12:00" can never be mistaken for an
 * upcoming date when it was in a past year.
 */
export function formatCardDate(
  iso: string,
  now: Date = new Date(),
  locale?: string,
): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const options: Intl.DateTimeFormatOptions = {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  };
  if (d.getFullYear() !== now.getFullYear()) options.year = 'numeric';
  return d.toLocaleString(locale, options);
}
