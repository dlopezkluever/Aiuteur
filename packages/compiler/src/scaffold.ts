import type { PackageOperation } from "@aiuteur/contract";

// Aiuteur's own wording for each operation (GENERATION-PACKAGE §8.3): versioned data, shown
// like every other layer, carrying no story, appearance or style. Changing a byte of any
// entry changes the Rendered request, so it needs a version bump (VC2) and an `evidence`
// reference (build rule R23). One owner: the layer catalog and this wording.

export interface Scaffold {
  readonly version: number;
  readonly evidence: string;
  readonly text: string;
}

export const SCAFFOLDS: Readonly<Record<PackageOperation, Scaffold>> = Object.freeze({
  "treatment.draft": Object.freeze({
    version: 1,
    evidence: "#101 first Draft Treatment scaffold; GENERATION-PACKAGE §8.3, §14",
    text:
      "Draft one Treatment from the Source Material section below. A Treatment is a short prose account of the whole story, " +
      "in present tense, that a reader can follow from beginning to end. Use the Source Material as the creator supplied it; " +
      "keep any line of dialogue it contains exactly as written. Return only the Treatment text.",
  }),
});

/**
 * What each guard refusal means, in words the model can act on. The reason codes are the guards' own (AI-map §3); a code
 * not listed here still names its guard and reason.
 */
const REPAIR_REASONS: Readonly<Record<string, string>> = Object.freeze({
  "G1:empty": "The response was empty.",
  "G1:not-well-formed-text": "The response contained characters that are not valid text.",
  "G2:unresolved-handle": "The response contained a bracketed reference such as [D1] that does not exist; write the text itself instead.",
  "G3:dialogue-not-verbatim": "A line of dialogue quoted in the Source Material is missing or was changed. Every quoted line must appear exactly as the Source Material writes it, character for character, with the same quotation marks.",
  "G3:dialogue-out-of-order": "The quoted lines of dialogue from the Source Material appear in a different order. Keep them in the order the Source Material gives them.",
  "G3:dialogue-count": "A quoted line of dialogue from the Source Material appears a different number of times than in the Source Material. Use each quoted line exactly as many times as the Source Material does.",
});

/** The one bounded repair call's wording (AI-RESPONSIBILITY-MAP §5): versioned data, like every scaffold. It names the refusing guard and reason, says what that means, and carries the refused response. */
export const REPAIR_SCAFFOLD = Object.freeze({
  version: 1,
  evidence: "VC14 EV-103-dev-live-20261202T2113 (change-records/T0-06/): dev-live, live-text-1, k=5, 30 samples; repair 17/30, repaired output cleared every guard 12/17, HELD 0/30, guard-violating output committed 0/20. AI-RESPONSIBILITY-MAP §5, GENERATION-PACKAGE §11",
  text: (failure: { readonly guard: string; readonly reason: string }, previous: string) => {
    const meaning = REPAIR_REASONS[`${failure.guard}:${failure.reason}`];
    return `Your previous response was refused by check ${failure.guard} (${failure.reason}). ${meaning === undefined ? "" : `${meaning} `}` +
      `Correct that problem and nothing else. Return only the corrected Treatment text. The refused response follows.\n\n${previous}`;
  },
});
