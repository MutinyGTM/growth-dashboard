// Emails left out of every growth-dashboard number. One list, shared by
// ingest-signups, pull-posthog and pull-data.
//
// INTERNAL: our own team and test accounts (Nick: @mutinyhq.com Oct 7 2026,
//   @gomomentic.com Momentic automated tests Oct 20 2026).
// SPAM: bot sign-up domains Kyle blocked at sign-up (Slack, Nov 30 2026) plus
//   70077007.xyz (19 accounts Nov 12–13 2026) and madupot.com. Subdomains count too
//   (x@tl6.brimac.net). Add new ones here, then run npm run ingest-signups and
//   npm run pull-posthog (Amplitude picks them up on the next pull-data).
export const INTERNAL_DOMAINS = ['mutinyhq.com', 'gomomentic.com'];
export const SPAM_DOMAINS = [
  'brimac.net',
  'euploading.com',
  'gloatinggoat.com',
  'repairhubde.com',
  'sablereels.com',
  'marchslurp.com',
  '70077007.xyz',
  'madupot.com', // 2 accounts Nov 24–25 2026 in the brimac burst (Nick, Nov 30)
];

const esc = (d) => d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const domainRx = (list) => new RegExp(`@([a-z0-9-]+\\.)*(${list.map(esc).join('|')})$`, 'i');

export const INTERNAL_EMAIL_RX = domainRx(INTERNAL_DOMAINS);
export const SPAM_EMAIL_RX = domainRx(SPAM_DOMAINS);
// Internal OR spam — use this to filter.
export const EXCLUDED_EMAIL_RX = domainRx([...INTERNAL_DOMAINS, ...SPAM_DOMAINS]);
export const isExcludedEmail = (e) => EXCLUDED_EMAIL_RX.test(String(e || '').trim());
export const isSpamEmail = (e) => SPAM_EMAIL_RX.test(String(e || '').trim());

// HogQL clause dropping spam domains for an email expression, e.g.
// notSpamSql('toString(properties.email)') → "AND NOT (... LIKE '%@brimac.net' ...)".
export const notSpamSql = (expr) => `AND NOT (${SPAM_DOMAINS.map((d) => `lower(${expr}) LIKE '%@${d}' OR lower(${expr}) LIKE '%.${d}'`).join(' OR ')})`;
