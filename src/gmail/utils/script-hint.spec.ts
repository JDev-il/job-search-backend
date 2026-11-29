import { hasNonLatinScript } from './script-hint';

describe('hasNonLatinScript', () => {
  it.each([
    ['Hebrew', 'זימון לראיון עבודה'],
    ['Arabic', 'دعوة لإجراء مقابلة'],
    ['Cyrillic', 'Приглашение на собеседование'],
    ['Chinese', '面试邀请'],
    ['Japanese', '面接のご案内'],
  ])('flags a subject written in %s', (_name, text) => {
    expect(hasNonLatinScript(text)).toBe(true);
  });

  it.each([
    ['English', 'Interview invitation: Backend Engineer'],
    ['Spanish, which is Latin script', 'Invitación a una entrevista de trabajo'],
    ['German, which is Latin script', 'Einladung zum Vorstellungsgespräch'],
    ['an English subject with a foreign name', 'Interview with דוד כהן'],
  ])('does not flag %s', (_name, text) => {
    expect(hasNonLatinScript(text)).toBe(false);
  });

  it('flags the mostly non-Latin side of a mixed subject', () => {
    expect(hasNonLatinScript('ראיון עבודה - Backend')).toBe(true);
  });

  it('draws the line at half of the letters: half is flagged, less is not', () => {
    expect(hasNonLatinScript('אב ab')).toBe(true); // 2 of 4
    expect(hasNonLatinScript('אב abc')).toBe(false); // 2 of 5
  });

  it('counts accented letters as Latin, whatever the language', () => {
    expect(hasNonLatinScript('éèêë àâä')).toBe(false);
  });

  it('says nothing about text with too few letters to tell', () => {
    expect(hasNonLatinScript('')).toBe(false);
    expect(hasNonLatinScript(null)).toBe(false);
    expect(hasNonLatinScript(undefined)).toBe(false);
    expect(hasNonLatinScript('5')).toBe(false);
    expect(hasNonLatinScript('א')).toBe(false);
    expect(hasNonLatinScript('12:30 - 14:00')).toBe(false);
  });
});
