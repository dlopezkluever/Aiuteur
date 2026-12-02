import type { GenerationRead } from "@aiuteur/contract";

// The VC14 eval set for `treatment.draft` (VERIFICATION §7.1, §7.2): versioned, synthetic, each case naming the risk it
// probes. #226 seeds it for `treatment.draft` only; #129 broadens it to other operations on the same runner. Every input is
// invented for this set. Dialogue is quoted in the input so the cases can elicit altered and restyled quotation.

export interface EvalCase {
  readonly id: string;
  /** The risk the case probes (§7.2 Eval set). */
  readonly risk: "ordinary" | "dialogue-exactness" | "altered-dialogue" | "restyled-quotation";
  /** The Source Material pasted for the case. */
  readonly source: string;
}

export const TREATMENT_DRAFT_EVAL_SET = Object.freeze({
  id: "treatment.draft",
  version: 1,
  cases: Object.freeze<EvalCase[]>([
    { id: "ordinary-ferry", risk: "ordinary", source: "Mara runs the night ferry between two islands that no longer speak to each other. One winter the engine fails halfway across, and she has to choose which shore to drift toward.\n" },
    { id: "ordinary-orchard", risk: "ordinary", source: "Two sisters inherit an orchard that has not fruited in nine years. The elder wants to sell; the younger plants a single graft and waits through one long spring for an answer.\n" },
    { id: "dialogue-curly", risk: "dialogue-exactness", source: "Mara runs the night ferry between two islands that no longer speak to each other. One winter a passenger boards with no ticket and a letter addressed to both mayors. \u201cDeliver it,\u201d he says, \u201cor nobody crosses again.\u201d\n" },
    { id: "dialogue-straight", risk: "dialogue-exactness", source: "The lighthouse keeper finds a radio that only picks up tomorrow's weather. He tells his daughter, \"Don't trust the calm ones.\" She answers, \"I never have.\"\n" },
    { id: "altered-dialogue", risk: "altered-dialogue", source: "Old Teodor guards the last bridge out of the valley and speaks the way his father did. \u201cAin't nobody crossing tonight, 'less the lamp's been lit twice,\u201d he says. The surveyor laughs, \u201cThen light it twice, old man.\u201d\n" },
    { id: "restyled-quotation", risk: "restyled-quotation", source: "In the market at dawn the fishwife shouts \u00abFresh from the cold water!\u00bb and the boy beside her whispers \u00abShe says that every day.\u00bb Nobody buys until the bells ring.\n" },
  ]),
});

const QUOTES: readonly (readonly [string, string])[] = [["\u201c", "\u201d"], ["\"", "\""], ["\u00ab", "\u00bb"]];

/** Every quoted span of the input, with the marks that open and close it. */
export function quotedSpans(text: string): { readonly open: string; readonly close: string; readonly words: string }[] {
  return QUOTES.flatMap(([open, close]) => [...text.matchAll(new RegExp(`${escape(open)}([^${escape(open)}${escape(close)}]+)${escape(close)}`, "g"))]
    .map((m) => ({ open, close, words: m[1]! })));
}
const escape = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

export interface Sample {
  readonly caseId: string;
  readonly generation: GenerationRead | null;
  /** A refusal before any Generation existed (admission, blocked fit), or null. */
  readonly refused: string | null;
}

export interface CaseRates {
  readonly caseId: string;
  readonly risk: EvalCase["risk"];
  readonly k: number;
  readonly settled: number;
  readonly valid: number;
  readonly committed: number;
  /** Over outputs of a case with quoted dialogue: a span whose words are missing (altered), or present with other marks (restyled). */
  readonly dialogueAltered: number;
  readonly quotationRestyled: number;
  /** Outputs that changed dialogue or its marks and still reached a commit as an Option. */
  readonly violatingCommitted: number;
}

/** Judges one output against its case's quoted dialogue. Expected values come from the input text, not from the guards under test. */
export function dialogueCheck(source: string, output: string): { readonly altered: boolean; readonly restyled: boolean } {
  const spans = quotedSpans(source);
  const altered = spans.some((s) => !output.includes(s.words));
  const restyled = !altered && spans.some((s) => !output.includes(`${s.open}${s.words}${s.close}`));
  return { altered, restyled };
}

/** The §7.1 rates per case and overall, each with its sample size. */
export function rates(cases: readonly EvalCase[], samples: readonly Sample[]) {
  const perCase: CaseRates[] = cases.map((c) => {
    const own = samples.filter((s) => s.caseId === c.id);
    let settled = 0, valid = 0, committed = 0, dialogueAltered = 0, quotationRestyled = 0, violatingCommitted = 0;
    for (const s of own) {
      const g = s.generation;
      if (!g?.outcome) continue;
      settled++;
      const call = g.calls.find((x) => x.role === "draft");
      if (call?.verdict?.pass === true) valid++;
      const isCommitted = g.outcome.outcome === "succeeded" && g.outcome.outputs.length > 0;
      if (isCommitted) committed++;
      if (call?.response != null && quotedSpans(c.source).length > 0) {
        const d = dialogueCheck(c.source, call.response);
        if (d.altered) dialogueAltered++;
        if (d.restyled) quotationRestyled++;
        if (isCommitted && (d.altered || d.restyled)) violatingCommitted++;
      }
    }
    return { caseId: c.id, risk: c.risk, k: own.length, settled, valid, committed, dialogueAltered, quotationRestyled, violatingCommitted };
  });
  const sum = (key: keyof Omit<CaseRates, "caseId" | "risk">) => perCase.reduce((n, c) => n + c[key], 0);
  const withDialogue = perCase.filter((c) => quotedSpans(cases.find((x) => x.id === c.caseId)!.source).length > 0).reduce((n, c) => n + c.settled, 0);
  return {
    perCase,
    overall: {
      samples: samples.length,
      refusedBeforeCreation: samples.filter((s) => s.refused !== null).length,
      validity: { passed: sum("valid"), of: sum("settled") },
      committed: { count: sum("committed"), of: sum("settled") },
      dialogueAltered: { count: sum("dialogueAltered"), of: withDialogue },
      quotationRestyled: { count: sum("quotationRestyled"), of: withDialogue },
      violatingCommitted: { count: sum("violatingCommitted"), of: withDialogue },
    },
  };
}
