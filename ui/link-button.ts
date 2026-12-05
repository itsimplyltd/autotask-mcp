/**
 * DOM half of the "Open in Autotask" link. Text nodes only: the cards render
 * untrusted PSA data and must never use innerHTML.
 */
/** The slice of the ext-apps App the link button needs. */
export interface LinkOpener {
  openLink(params: { url: string }): Promise<{ isError?: boolean } | undefined | void>;
}

/**
 * A button that opens `url` through the host (the card is sandboxed, so a
 * plain anchor would be blocked), plus a hidden fallback line that shows the
 * URL as selectable text when the host refuses or errors.
 */
export function openLinkButton(app: LinkOpener, label: string, url: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'autotask-link';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn--outline';
  btn.append(label);

  const fallback = document.createElement('div');
  fallback.className = 'link-fallback';
  fallback.hidden = true;
  fallback.append(url);

  btn.addEventListener('click', async () => {
    try {
      const res = await app.openLink({ url });
      if (res && (res as { isError?: boolean }).isError) fallback.hidden = false;
    } catch {
      fallback.hidden = false;
    }
  });

  wrap.append(btn, fallback);
  return wrap;
}
