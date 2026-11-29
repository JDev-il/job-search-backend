import { SECOND_LEVEL_DOMAIN_SUFFIXES } from './gmail-data';

describe('SECOND_LEVEL_DOMAIN_SUFFIXES', () => {
  it('holds the suffixes of the markets the app is used in', () => {
    for (const suffix of ['co.il', 'co.uk', 'com.au', 'co.jp', 'com.br']) {
      expect(SECOND_LEVEL_DOMAIN_SUFFIXES.has(suffix)).toBe(true);
    }
  });

  it('lists only bare lower-case two-label suffixes, which is what the company-name and registry lookups expect', () => {
    for (const suffix of SECOND_LEVEL_DOMAIN_SUFFIXES) expect(suffix).toMatch(/^[a-z0-9-]+\.[a-z0-9-]+$/);
  });
});
