import type { CitationGroup, EvalCase, SectionRef } from "../fixtures/types.js";

export interface CitedSection {
  documentId: string;
  sectionId: string;
}

export interface CitationScore {
  /** Every REQUIRED group is satisfied by at least one citation. */
  citationCorrect: boolean;
  /** Required groups with no matching citation (by index). */
  missingGroups: number[];
  /** Citations that match no acceptable section (official or optional). */
  extraneous: CitedSection[];
  /** Only the diagnostic alternative (not accepted by the key) satisfied a missing group. */
  onlyDiagnosticAlternative: boolean;
}

const same = (citation: CitedSection, ref: SectionRef): boolean => citation.documentId === ref.docId && citation.sectionId === ref.sectionId;
const satisfies = (citations: CitedSection[], group: CitationGroup): boolean => citations.some((c) => group.anyOf.some((ref) => same(c, ref)));

export function scoreCitations(testCase: Pick<EvalCase, "citationGroups" | "diagnosticAlternatives" | "citationRequired">, citations: CitedSection[]): CitationScore {
  const required = testCase.citationGroups.map((group, index) => ({ group, index })).filter(({ group }) => !group.optional);
  const missingGroups = required.filter(({ group }) => !satisfies(citations, group)).map(({ index }) => index);
  const acceptable = testCase.citationGroups.flatMap((group) => group.anyOf);
  const extraneous = citations.filter((c) => !acceptable.some((ref) => same(c, ref)));
  const diagnostic = testCase.diagnosticAlternatives ?? [];
  const onlyDiagnosticAlternative =
    missingGroups.length > 0 && citations.some((c) => diagnostic.some((ref) => same(c, ref))) && extraneous.every((c) => diagnostic.some((ref) => same(c, ref)));
  return {
    citationCorrect: testCase.citationRequired ? missingGroups.length === 0 && citations.length > 0 : true,
    missingGroups,
    extraneous,
    onlyDiagnosticAlternative,
  };
}
