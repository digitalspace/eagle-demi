/** One entry per screen: adding a page is a row here, a route, and a component. */

export const GROUPS = ['Discover', 'Account', 'Operate', 'Reference'] as const;
type Group = (typeof GROUPS)[number];

export interface Screen {
  key: string;
  label: string;
  /** null = reachable by router and the account menu, but not listed in the sidebar. */
  group: Group | null;
  path: string;
  /** The screen shows a failed projects read in its own card, so the shell bar would repeat it. */
  ownsLoadError?: boolean;
}

export const SCREENS: Screen[] = [
  { key: 'me', label: 'Overview', group: 'Account', path: '/workspace' },
  { key: 'sessions', label: 'Active sessions', group: 'Account', path: '/sessions' },
  { key: 'map', label: 'Map Explorer', group: 'Discover', path: '/map' },
  { key: 'search', label: 'Search', group: 'Discover', path: '/search' },
  { key: 'summary', label: 'AI Search Summary', group: 'Discover', path: '/summary' },
  // The picker; /projects/:id under it is the same screen, so both share this key and info panel.
  { key: 'project', label: 'AI Project Summary', group: 'Discover', path: '/projects', ownsLoadError: true },
  { key: 'project-details', label: 'Project details', group: 'Discover', path: '/project-details', ownsLoadError: true },
  { key: 'workplans', label: 'Workplans', group: 'Discover', path: '/workplans' },
  { key: 'notify', label: 'eagle-notify', group: 'Operate', path: '/notify' },
  { key: 'links', label: 'Short URLs', group: 'Operate', path: '/links' },
  { key: 'rbac', label: 'Access model', group: 'Reference', path: '/rbac' },
  { key: 'api', label: 'API documentation', group: 'Reference', path: '/developers' },
  { key: 'keys', label: 'API keys', group: 'Reference', path: '/keys' }
];

export interface Tech {
  title: string;
  chips: string[];
  note: string;
}

/** Per-screen technology provenance, drawn from the repo README and package manifests. */
export const TECH: Record<string, Tech> = {
  me: {
    title: 'My account',
    chips: ['Cosmos DB — userdata', 'GET /me/data', 'Keycloak token claims', 'localStorage preferences', 'Cosmos DB — links'],
    note: 'Saved areas and preferences arrive in one read of /me/data, keyed by the Keycloak id in the token, so the API never returns another account’s row. Name, email, IDIR, roles and groups are token claims and are read-only here. A preference change is written to this browser’s localStorage first and pushed to the account after, so it holds even when the API call fails. “Apply on map” writes the saved ring into the same shared signal the lasso tool writes, which is why Map Explorer already shows the shape when it opens. The short-link list is filtered in the browser from the rows the API was willing to send.'
  },
  map: {
    title: 'Map Explorer',
    chips: ['MapLibre GL + clustered GeoJSON', 'Esri tiles (keyless)', 'DataBC Wildfire WFS (live)', 'AI Search — projects (GeographyPoint)', 'Cosmos DB — boundaries'],
    note: 'Centroids are stored and returned as [longitude, latitude] end to end; boundary geometry comes from the boundaries container as GeoJSON. Tiles come from Esri’s keyless ArcGIS Online services in every environment, each credited with its own providers. The fire layer polls DataBC’s WFS straight from the browser; the backend’s own wildfire sync only tags project search results.'
  },
  search: {
    title: 'Search',
    chips: ['Azure AI Search (Basic)', 'projects, documents, chunks indexes', 'Cosmos DB NoSQL', '_ts high-water indexers', 'read[] ACL filter', 'MinIO / S3 download'],
    note: 'Indexers pull from Cosmos every five minutes; nothing is pushed. Counts use the same WHERE fragment as the read, so totals never leak hidden records. "Inside documents" searches extracted passages instead of record fields, over the chunks index and lexical BM25: ids take the form <documentId>::p<page>::c<index>, so a passage always resolves back to its page and re-ingest reconciles rather than duplicating. A download link resolves a five-minute presigned URL under the same ACL as the row.'
  },
  summary: {
    title: 'AI Search Summary',
    chips: ['Azure AI Foundry — gpt-4.1-mini', 'retrieval over chunks index', 'server-side citation resolution', 'managed identity, keyless', 'token-based cost estimate'],
    note: 'The model only ever emits a source number; the API maps those numbers back to real chunk ids under the caller’s access, which is what lets a citation render as a link.'
  },
  project: {
    title: 'AI Project Summary',
    chips: ['Azure AI Foundry — gpt-4.1-mini', 'Cosmos DB — projectSummaries', 'per-document chunk retrieval', 'server-side citation resolution', 'generated offline, read online'],
    note: 'Nothing on this page calls a model. One script reads the project’s own documents, asks for JSON per section and writes a single row to the projectSummaries container; the page reads that row and the live project record, and joins nation names to registry organisation rows in code so an address is never something a model wrote. A section whose source document is missing is stored as null and hidden here rather than invented, which is why the federal block can be a one-line note.'
  },
  'project-details': {
    title: 'Project details',
    chips: ['DEMI GET /projects/:id', 'NRPTI public search API (live)', 'read in the browser, nothing stored'],
    note: 'One page per project with extra data beside the summary, one section per source. The project search is the same list AI Project Summary uses. NRPTI mines and compliance records are read live from the public NRPTI API by the project’s Eagle id; records that came from EPIC are left out, since EPIC already publishes them.'
  },
  workplans: {
    title: 'Workplans',
    chips: ['DEMI GET /workplans', 'Cosmos DB — works', 'Track works + 1996 and 2002 sheet works', 'staff only, dev and test only', 'read only'],
    note: 'One read returns every live work, from Track and from the business spreadsheets, for the projects the caller may read at staff level. The route is registered on dev and test only, so anywhere else the page shows a note in place of the works. The screen writes nothing; filters and the timeline, list, pipeline and lookahead views are worked out in the browser.'
  },
  notify: {
    title: 'eagle-notify',
    chips: ['Keycloak bearer token', 'eagle-notify /staff/stats', 'Azure Communication Services'],
    note: 'DEMI holds no mailing list of its own. eagle-notify is a different origin, so the screen attaches the Keycloak token explicitly rather than through the app’s fetch interceptor. Figures are sample data until NOTIFY_API_LOCATION is configured and the stats call succeeds.'
  },
  links: {
    title: 'Short URLs',
    chips: ['Cosmos DB — links', 'Front Door route demi', '302 no-store redirect', 'audit log'],
    note: 'Codes are 3–64 letters, digits, hyphens or underscores; left blank, DEMI generates one. Destinations must be an https gov.bc.ca address. Printed/emailed links resolve through projects.eao.gov.bc.ca, where Front Door route demi sends /s/* to og-demi (APIM), then demi-api.'
  },
  rbac: {
    title: 'Access model',
    chips: ['Keycloak realm eao-epic', 'POST /access/simulate', 'access-sql.js resolveAccess / canRead', 'read[] + project scope', 'field catalog + dials'],
    note: 'Describe a caller — roles, identity provider, team projects, key project scope, a Selected Credential — and the screen posts it to the access engine, which answers with that caller’s level, tier, ladder rows and field catalogs. The screen holds no rules of its own, so it cannot drift from the API. Team project ids are a grant, opening the level-1 team arm; a projectScope list is the opposite, a restriction ANDed into every read that shows as tier scoped.'
  },
  keys: {
    title: 'API keys',
    chips: ['Cosmos DB — apikeys', 'SHA-256 + timingSafeEqual', 'Keycloak roles + scope', 'express-rate-limit', 'audit log'],
    note: 'A key’s roles and project scope are resolved before the privilege check, so a privileged key carrying a scope is privileged within those projects only. ADMIN_API_KEY is break-glass: one shared secret with no identity.'
  },
  sessions: {
    title: 'Active sessions',
    chips: ['keycloak-js', 'local token claims'],
    note: 'DEMI keeps no session store; tokens are stateless. This list reads only the current browser’s Keycloak token — other devices are not visible or revocable from here. Signing out ends this browser’s session at the identity provider, not any admin API call.'
  },
  api: {
    title: 'API documentation',
    chips: ['swagger-ui-express', 'Keycloak realm eao-epic', 'JWKS, RS256 pinned', 'registry API keys', 'express-rate-limit'],
    note: 'Swagger is mounted in dev and test only, so this link is a 404 anywhere else.'
  }
};

export const TECH_CHIP = 'display: inline-flex; padding: 0.1rem 0.45rem; border: var(--layout-border-width-small) solid var(--surface-color-border-default); border-radius: var(--layout-border-radius-circular); font: var(--typography-regular-label); background: var(--surface-color-background-white); color: var(--typography-color-secondary);';
