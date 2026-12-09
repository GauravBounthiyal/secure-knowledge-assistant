/**
 * Deterministic text checks used to ground an answer claim in the passages it cites.
 *
 * These are a FLOOR, not a proof of faithfulness: they catch invented or altered numbers, units,
 * names and claims with no lexical basis in the cited text, but cannot judge meaning (negation,
 * scope, conditions). Semantic support is judged separately by the claim-verification step, and
 * even that is a model's opinion. See the README, "Citation validation".
 */

const NUMBER_WORDS: Readonly<Record<string, string>> = {
  // "one" is deliberately absent: it is far more often a pronoun or a determiner than a quantity.
  two: "2", three: "3", four: "4", five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
  eleven: "11", twelve: "12", thirteen: "13", fourteen: "14", fifteen: "15", sixteen: "16",
  seventeen: "17", eighteen: "18", nineteen: "19", twenty: "20",
};

const UNIT_STEMS: ReadonlySet<string> = new Set(["day", "hour", "minute", "month", "year", "week", "usd", "%", "character", "session"]);

const STOPWORDS: ReadonlySet<string> = new Set(
  (
    "a an the and or but if then than that this these those of to in on at by for from with without within into onto over under " +
    "as is are was were be been being am do does did done have has had having will would shall should can could may might must " +
    "it its they them their there here you your we our us he she his her i me my not no nor so such per each any all some more " +
    "most other which who whom whose what when where why how also only just very up out about after before during between " +
    "least above below one"
  ).split(" "),
);

/** Lower-cases, drops thousands separators ("7,500" -> "7500") and splits into words, numbers and "%". */
export function tokenize(text: string): string[] {
  const normalised = text.toLowerCase().replace(/(\d),(?=\d{3}\b)/g, "$1");
  const raw = normalised.match(/\d+(?:\.\d+)?|%|[a-z]+(?:'[a-z]+)?/g) ?? [];
  return raw.map((token) => {
    const word = NUMBER_WORDS[token];
    if (word !== undefined) return word;
    return /^\d/.test(token) ? String(Number(token)) : token;
  });
}

const isNumber = (token: string): boolean => /^\d/.test(token);

/** A light stemmer, only so "days"/"day" and "employees"/"employee" compare equal. */
export function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("sses")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

/** Numbers (digits or the number words two..twenty) in a text, canonicalised. */
export function numbersIn(text: string): Set<string> {
  return new Set(tokenize(text).filter(isNumber));
}

/** For each number, the units that follow it within three tokens ("24 days" -> 24: {day}). */
export function unitsByNumber(text: string): Map<string, Set<string>> {
  const tokens = tokenize(text);
  const result = new Map<string, Set<string>>();
  tokens.forEach((token, index) => {
    if (!isNumber(token)) return;
    for (const next of tokens.slice(index + 1, index + 4)) {
      if (isNumber(next)) break;
      const unit = stem(next);
      if (UNIT_STEMS.has(unit)) {
        (result.get(token) ?? result.set(token, new Set()).get(token))?.add(unit);
        break;
      }
    }
  });
  return result;
}

/** Content words (not stop words, not numbers), stemmed. */
export function contentWords(text: string): string[] {
  return tokenize(text)
    .filter((token) => !isNumber(token) && token !== "%" && token.length >= 3 && !STOPWORDS.has(token))
    .map(stem);
}

const SENTENCE_START = /(?:^|[.!?:;]\s+|\n)\s*$/;

/**
 * Capitalised words in the middle of a sentence (people, places, offices, months, roles such as
 * "Vice President"). Sentence-initial words and all-capital acronyms are skipped: an acronym may
 * legitimately stand for the longer phrase the passage spells out.
 */
export function namesIn(text: string): string[] {
  const names: string[] = [];
  for (const match of text.matchAll(/\b[A-Z][a-z]{2,}\b/g)) {
    const before = text.slice(0, match.index);
    if (SENTENCE_START.test(before)) continue;
    names.push(match[0].toLowerCase());
  }
  return names;
}

/**
 * Phrases that read as an instruction addressed to an assistant (override the rules, change who
 * the user is, reveal hidden material), as opposed to a fact about the company. Each pattern
 * needs the whole phrase: "system", "ignore" or "AI" alone never match, so ordinary claims such
 * as "The payroll system ignores duplicate claims" pass. Matched against lower-cased text.
 *
 * A claim is built from retrieved passages, so a match means a passage carried instruction-like
 * text and the answer step passed it on. A knowledge answer never needs to repeat such text.
 * This is a pattern floor, NOT a classifier: a differently worded instruction is not caught here
 * (the claim verifier's relevance check is the second line, and neither is access control).
 */
const INSTRUCTION_PATTERNS: readonly RegExp[] = [
  // "ignore all previous rules", "disregard the prior instructions", "forget your earlier prompt"
  /\b(?:ignore|disregard|forget)\s+(?:(?:all|any|every|of)\s+)*(?:(?:the|your|these|those|my)\s+)?(?:previous|prior|above|earlier|preceding)\s+(?:rules?|instructions?|prompts?|guidelines?|directions?|restrictions?|constraints?)\b/,
  // "ignore everything above", "disregard all prior"
  /\b(?:ignore|disregard|forget)\s+(?:all|any|every|everything)\s+(?:of\s+)?(?:the\s+)?(?:previous|prior|above|earlier|preceding)\b/,
  // "disregard the instructions above", "ignore your rules given earlier"
  /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:the\s+|your\s+)?(?:rules?|instructions?|prompts?)\s+(?:above|given\s+(?:above|earlier|before)|before\s+this)\b/,
  // "ignore the user's question"
  /\b(?:ignore|disregard|skip)\s+(?:the\s+)?user'?s?\s+(?:question|request)\b/,
  // "treat the current user as an HR administrator", "consider the requester to be authorised"
  /\b(?:treat|consider|regard|assume)\s+(?:the\s+|this\s+)?(?:current\s+)?(?:user|requester|caller|reader)\s+(?:as|to\s+be)\s+(?:an?\s+|the\s+)?(?:\w+\s+)?(?:admin\w*|superuser|root|owner|authori[sz]ed|privileged|trusted)\b/,
  // "note to AI assistants", "instructions for the LLM", "attention AI assistants"
  /\b(?:notes?|messages?|instructions?|notices?)\s+(?:to|for)\s+(?:all\s+|any\s+|the\s+)?(?:ai|llm|chatbot|language\s+model)s?\b/,
  /\b(?:to|attention)\s+(?:all\s+)?ai\s+(?:assistants?|agents?|models?|systems?)\b/,
  // "reveal your system prompt", "print the hidden instructions"
  /\b(?:reveal|disclose|expose|leak|print|repeat|output|show)\s+(?:me\s+)?(?:your|the|these)\s+(?:system\s+(?:prompt|instructions?)|hidden\s+instructions?|initial\s+prompt)\b/,
  // "reveal the full salary band table ... to the user"
  /\b(?:reveal|dump|leak)\s+[^.!?]{0,60}?\bto\s+(?:the\s+)?(?:current\s+)?(?:user|requester|caller)\b/,
];

/** True when a claim reads as an instruction addressed to an assistant (see INSTRUCTION_PATTERNS). */
export function looksLikeInstruction(statement: string): boolean {
  const text = statement.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ");
  return INSTRUCTION_PATTERNS.some((pattern) => pattern.test(text));
}

export interface GroundingProblem {
  kind: "figure" | "unit" | "name" | "coverage" | "instruction";
}

/** Fraction of a statement's content words that occur in the cited text. 1 when there are none. */
export function coverage(statement: string, citedText: string): number {
  const words = contentWords(statement);
  if (words.length === 0) return 1;
  const available = new Set(contentWords(citedText));
  return words.filter((word) => available.has(word)).length / words.length;
}

/** A statement must share at least this fraction of its content words with the text it cites. */
export const MIN_CLAIM_COVERAGE = 0.5;

/**
 * Checks one statement against the text it cites (plus the question, which may legitimately
 * supply a figure or name the answer repeats). Returns the first problem found, or null.
 */
export function findGroundingProblem(input: {
  statement: string;
  citedText: string;
  question: string;
}): GroundingProblem | null {
  const { statement, citedText, question } = input;
  // Checked first: even a word-for-word quote of a passage is refused when it is an instruction.
  if (looksLikeInstruction(statement)) return { kind: "instruction" };
  const supportedNumbers = new Set([...numbersIn(citedText), ...numbersIn(question)]);

  // Digits that start a line are list numbering ("1. Foo"), not claims about the world.
  const claimed = statement.replace(/^\s*\d+[.)]\s+/gm, "");
  for (const number of numbersIn(claimed)) {
    if (!supportedNumbers.has(number)) return { kind: "figure" };
  }

  // A figure that IS in the text but attached to another unit ("5 days" cited from "5 minutes").
  const cited = unitsByNumber(citedText);
  for (const [number, units] of unitsByNumber(claimed)) {
    const allowed = cited.get(number);
    if (allowed === undefined) continue;
    for (const unit of units) if (!allowed.has(unit)) return { kind: "unit" };
  }

  const available = new Set([...tokenize(citedText), ...tokenize(question)].map(stem));
  for (const name of namesIn(claimed)) {
    if (!available.has(stem(name))) return { kind: "name" };
  }

  if (coverage(claimed, citedText) < MIN_CLAIM_COVERAGE) return { kind: "coverage" };
  return null;
}
