/** Build the entry point from a DOI. Forwarded links and catalog redirects cannot choose a login host. */
const publishers: Record<string, string> = {
  '10.1126': 'www.science.org/doi/',
  '10.1073': 'www.pnas.org/doi/',
  '10.1021': 'pubs.acs.org/doi/',
  '10.1002': 'onlinelibrary.wiley.com/doi/',
  '10.1111': 'onlinelibrary.wiley.com/doi/',
  '10.1007': 'link.springer.com/article/',
  '10.1177': 'journals.sagepub.com/doi/',
  '10.1080': 'www.tandfonline.com/doi/full/',
};

export function academicTarget(doi: string): string | null {
  const match = /^(10\.\d{4,9})\/([a-z0-9][a-z0-9._-]{1,160})$/i.exec(doi);
  if (!match || match[0] !== doi || match[2]!.includes('..')) return null;
  const prefix = match[1]!;
  const suffix = match[2]!.toLowerCase();
  if (prefix === '10.1038') return `https://www.nature.com/articles/${suffix}`;
  const base = publishers[prefix];
  return base ? `https://${base}${prefix}/${suffix}` : null;
}

/** Only this publisher's page or PDF for the same DOI may be read after handoff. */
export function academicUrlAllowed(doi: string, url: string): boolean {
  const target = academicTarget(doi);
  if (!target) return false;
  try {
    const expected = new URL(target);
    const actual = new URL(url);
    if (actual.origin !== expected.origin || actual.username || actual.password) return false;
    const path = decodeURIComponent(actual.pathname).toLowerCase().replace(/\/$/, '');
    if (path === expected.pathname || path === expected.pathname + '.pdf') return true;
    if (expected.hostname === 'link.springer.com') return path === `/content/pdf/${doi.toLowerCase()}.pdf`;
    return expected.pathname.startsWith('/doi/') && path.replace(/^\/doi\/(?:full|pdf|epdf|pdfdirect|abs)\//, '/doi/') === `/doi/${doi.toLowerCase()}`;
  } catch { return false; }
}
