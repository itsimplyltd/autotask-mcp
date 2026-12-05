/**
 * DOM half of the "Open in Autotask" link. Text nodes only: the cards render
 * untrusted PSA data and must never use innerHTML.
 */
/** The slice of the ext-apps App the link button needs. */
export interface LinkOpener {
  openLink(params: { url: string }): Promise<{ isError?: boolean } | undefined | void>;
}

/**
 * An Open button (opens `url` through the host; the card is sandboxed, so a
 * plain anchor would be blocked) and a Copy link button, with the URL always
 * shown beneath as selectable text. Hosts open links in an embedded browser
 * that device-compliance policies can block, so the address is the useful part.
 */
export function openLinkButton(app: LinkOpener, label: string, url: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'autotask-link';

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn btn--outline';
  btn.append(label);

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'btn btn--outline';
  copy.append('Copy link');

  const fallback = document.createElement('div');
  fallback.className = 'link-fallback';
  fallback.append(url);

  btn.addEventListener('click', async () => {
    try {
      await app.openLink({ url });
    } catch {
      /* the URL is always visible below */
    }
  });

  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  const setCopyText = (text: string, revert: boolean) => {
    copy.textContent = text;
    if (resetTimer) clearTimeout(resetTimer);
    if (revert) resetTimer = setTimeout(() => { copy.textContent = 'Copy link'; }, 2000);
  };

  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopyText('Copied', true);
    } catch {
      // The sandbox may block the clipboard: select the address so Ctrl+C works.
      const range = document.createRange();
      range.selectNodeContents(fallback);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      setCopyText('Press Ctrl+C', false);
    }
  });

  wrap.append(btn, copy, fallback);
  return wrap;
}
