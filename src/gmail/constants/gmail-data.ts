// The ATS, job-board and assessment-platform domain lists that used to live here are now rows of the
// `sender_registry` table (seeded by the AddSenderRegistry migration, read through SenderRegistryService).

/**
 * Two-label suffixes (second-level registries under a country code) where the
 * company is the label in FRONT of the suffix: acme.co.il -> acme, not "co".
 * The common ones for the markets this app is used in, not the full public
 * suffix list: a domain under a suffix missing here is read as if it had a
 * one-label suffix.
 */
export const SECOND_LEVEL_DOMAIN_SUFFIXES: ReadonlySet<string> = new Set([
  // Israel
  'co.il', 'org.il', 'ac.il', 'gov.il', 'net.il', 'muni.il', 'k12.il', 'idf.il',
  // United Kingdom
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk', 'net.uk', 'sch.uk',
  // Australia, New Zealand
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'asn.au', 'id.au',
  'co.nz', 'org.nz', 'net.nz', 'ac.nz', 'govt.nz',
  // Asia
  'co.jp', 'or.jp', 'ne.jp', 'ac.jp', 'go.jp',
  'co.in', 'net.in', 'org.in', 'ac.in', 'gov.in', 'firm.in', 'gen.in', 'ind.in',
  'co.kr', 'or.kr', 'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'com.hk', 'com.tw',
  'com.sg', 'edu.sg', 'com.my', 'com.ph', 'co.id', 'co.th', 'com.vn',
  // Americas
  'com.br', 'net.br', 'org.br', 'gov.br', 'edu.br', 'com.mx', 'com.ar', 'com.co', 'com.pe', 'com.ve',
  // Africa, Middle East, Europe
  'co.za', 'org.za', 'com.ng', 'co.ke', 'com.eg', 'com.sa', 'com.pk', 'com.tr',
  'com.ua', 'com.pl', 'com.pt', 'com.gr', 'com.cy',
]);
