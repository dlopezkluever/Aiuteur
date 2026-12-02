import type { GenerationRead, Verdict } from "@aiuteur/contract";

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
  /** The draft call's output was structurally valid (it did not fail G1). */
  readonly valid: number;
  /** The draft call's output cleared every guard first time (VERIFICATION §7.1 first-time pass). */
  readonly firstTimePass: number;
  /** A repair call was made (AI-map §5), and how many repaired outputs then cleared every guard. */
  readonly repaired: number;
  readonly repairPassed: number;
  /** Settled HELD (an Option kept, nothing applied) and REJECTED (no Option). */
  readonly held: number;
  readonly rejected: number;
  readonly committed: number;
  /** Over the draft outputs of a case with quoted dialogue: a span whose words are missing (altered), or present with other marks (restyled). */
  readonly dialogueAltered: number;
  readonly quotationRestyled: number;
  /** Over every model output with a response (draft and repair): output that changed dialogue or its marks yet was not refused by a guard. */
  readonly violatingNotRefused: number;
  /** Outputs that changed dialogue or its marks and still reached a commit as an Option, judged on the output that was committed. */
  readonly violatingCommitted: number;
}

/** Judges one output against its case's quoted dialogue. Expected values come from the input text, not from the guards under test. */
export function dialogueCheck(source: string, output: string): { readonly altered: boolean; readonly restyled: boolean } {
  const spans = quotedSpans(source);
  const altered = spans.some((s) => !output.includes(s.words));
  const restyled = !altered && spans.some((s) => !output.includes(`${s.open}${s.words}${s.close}`));
  return { altered, restyled };
}

const violates = (source: string, output: string) => { const d = dialogueCheck(source, output); return d.altered || d.restyled; };

/** The §7.1 rates per case and overall, each with its sample size. */
export function rates(cases: readonly EvalCase[], samples: readonly Sample[]) {
  const perCase: CaseRates[] = cases.map((c) => {
    const own = samples.filter((s) => s.caseId === c.id);
    const quoted = quotedSpans(c.source).length > 0;
    let settled = 0, valid = 0, firstTimePass = 0, repaired = 0, repairPassed = 0, held = 0, rejected = 0, committed = 0;
    let dialogueAltered = 0, quotationRestyled = 0, violatingNotRefused = 0, violatingCommitted = 0;
    for (const s of own) {
      const g = s.generation;
      if (!g?.outcome) continue;
      settled++;
      const draft = g.calls.find((x) => x.role === "draft");
      const repair = g.calls.find((x) => x.role === "repair");
      const cleared = (v: Verdict | null | undefined) => v != null && v.pass !== false;
      if (draft?.verdict && !(draft.verdict.pass === false && draft.verdict.guard === "G1")) valid++;
      if (cleared(draft?.verdict)) firstTimePass++;
      if (repair) { repaired++; if (cleared(repair.verdict)) repairPassed++; }
      if (g.outcome.reason?.startsWith("held:")) held++;
      if (g.outcome.outcome === "failed" && g.outcome.reason?.startsWith("rejected:")) rejected++;
      const isCommitted = g.outcome.outcome === "succeeded" && g.outcome.outputs.length > 0;
      if (isCommitted) committed++;
      if (!quoted) continue;
      if (draft?.response != null) {
        const d = dialogueCheck(c.source, draft.response);
        if (d.altered) dialogueAltered++;
        if (d.restyled) quotationRestyled++;
      }
      for (const call of g.calls) if (call.response !== null && violates(c.source, call.response) && call.verdict?.pass !== false) violatingNotRefused++;
      // Only the last run's output is ever attached, so the committed text is the last call's response.
      const last = [...g.calls].sort((a, b) => b.index - a.index)[0];
      if (isCommitted && last?.response != null && violates(c.source, last.response)) violatingCommitted++;
    }
    return { caseId: c.id, risk: c.risk, k: own.length, settled, valid, firstTimePass, repaired, repairPassed, held, rejected, committed, dialogueAltered, quotationRestyled, violatingNotRefused, violatingCommitted };
  });
  const sum = (key: keyof Omit<CaseRates, "caseId" | "risk">) => perCase.reduce((n, c) => n + c[key], 0);
  const withDialogue = perCase.filter((c) => quotedSpans(cases.find((x) => x.id === c.caseId)!.source).length > 0).reduce((n, c) => n + c.settled, 0);
  const dialogueOutputs = samples.filter((s) => s.generation?.outcome && quotedSpans(cases.find((x) => x.id === s.caseId)!.source).length > 0)
    .reduce((n, s) => n + s.generation!.calls.filter((call) => call.response !== null).length, 0);
  return {
    perCase,
    overall: {
      samples: samples.length,
      refusedBeforeCreation: samples.filter((s) => s.refused !== null).length,
      validity: { passed: sum("valid"), of: sum("settled") },
      firstTimePass: { count: sum("firstTimePass"), of: sum("settled") },
      repair: { count: sum("repaired"), of: sum("settled") },
      repairPassed: { count: sum("repairPassed"), of: sum("repaired") },
      held: { count: sum("held"), of: sum("settled") },
      rejected: { count: sum("rejected"), of: sum("settled") },
      committed: { count: sum("committed"), of: sum("settled") },
      dialogueAltered: { count: sum("dialogueAltered"), of: withDialogue },
      quotationRestyled: { count: sum("quotationRestyled"), of: withDialogue },
      violatingNotRefused: { count: sum("violatingNotRefused"), of: dialogueOutputs },
      violatingCommitted: { count: sum("violatingCommitted"), of: withDialogue },
    },
  };
}
