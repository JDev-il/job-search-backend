const LETTER = /\p{L}/gu;
const LATIN_LETTER = /\p{Script=Latin}/gu;

/** Fewer letters than this say nothing about a language ("Re: 5", "OK"). */
const MIN_LETTERS = 2;
/** At least this share of the letters must be outside the Latin script. */
const NON_LATIN_SHARE = 0.5;

/**
 * True when most of the text's letters are not Latin (Hebrew, Arabic, Cyrillic, CJK ...). A hint only,
 * from the script and never the language: Spanish and German are Latin and pass as "not flagged".
 * The pipeline reads English, so a mail whose subject is mostly non-Latin is one it cannot read,
 * and that is a different answer from "this mail says nothing".
 * An English subject with a foreign name in it ("Interview with דוד כהן") is not flagged.
 */
export function hasNonLatinScript(text: string | null | undefined): boolean {
  if (!text) return false;
  const letters = text.match(LETTER)?.length ?? 0;
  if (letters < MIN_LETTERS) return false;
  const latin = text.match(LATIN_LETTER)?.length ?? 0;
  return (letters - latin) / letters >= NON_LATIN_SHARE;
}
