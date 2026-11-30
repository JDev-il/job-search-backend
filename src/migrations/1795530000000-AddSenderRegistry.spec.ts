import { SENDER_REGISTRY_SEED_JOB_BOARDS, SENDER_REGISTRY_SEED_PLATFORMS } from './1795530000000-AddSenderRegistry';

// The seed is what the pipeline starts with: before the registry these lists were constants in the code,
// and a domain lost from them would silently stop being read as an application platform.
describe('sender registry seed', () => {
  const all = [...SENDER_REGISTRY_SEED_PLATFORMS, ...SENDER_REGISTRY_SEED_JOB_BOARDS];

  it('keeps the application platforms: their mail is linked by thread, and shown to the model when the rules find nothing', () => {
    for (const platform of ['greenhouse.io', 'lever.co', 'myworkdayjobs.com', 'comeet.io', 'hackerrank.com']) {
      expect(SENDER_REGISTRY_SEED_PLATFORMS).toContain(platform);
    }
  });

  it('keeps the job boards apart from the platforms: the model is not shown their mail unless the rules found something', () => {
    for (const board of ['indeed.com', 'linkedin.com', 'glassdoor.com', 'alljobs.co.il']) {
      expect(SENDER_REGISTRY_SEED_JOB_BOARDS).toContain(board);
      expect(SENDER_REGISTRY_SEED_PLATFORMS).not.toContain(board);
    }
  });

  it('lists each domain once, across both lists (the table has one row per domain)', () => {
    expect(new Set(all).size).toBe(all.length);
  });

  it('lists only bare lower-case domains, which is what the label match expects', () => {
    for (const domain of all) expect(domain).toMatch(/^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
  });
});
