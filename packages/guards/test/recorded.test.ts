import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { dialogueCheck, loadRecordings, type RecordedProposal } from "@aiuteur/testing";
import { checkTreatment } from "../src/index.ts";

// VC2 (VERIFICATION §4): the guards over real model outputs recorded in dev-live (§3.5; Record 7 DL7.5), pure, no model.
// Zero tolerance (§7.2): every output that changed a quoted line or its marks is refused. The judge, `dialogueCheck`, reads its
// expectations from the input text and shares no code with G3.

const repo = new URL("../../../", import.meta.url);
function recordings(file: string, record: string): readonly RecordedProposal[] {
  const data = JSON.parse(readFileSync(new URL(file, repo), "utf8")) as { evidence: string };
  return loadRecordings(data, JSON.parse(readFileSync(new URL(`change-records/${record}/${data.evidence}.json`, repo), "utf8")));
}
const live = (p: RecordedProposal) => {
  if (p.source.kind === "synthetic") throw new Error("expected a live recording");
  return p.source;
};
const violates = (p: RecordedProposal) => { const d = dialogueCheck(live(p).input, p.response); return d.altered || d.restyled; };

describe("guards over dev-live recorded proposals", () => {
  it("the #226 baseline (captured with G1 only): every altered or restyled output is refused by G3, and every faithful one passes", () => {
    const baseline = recordings("packages/testing/recordings/treatment-draft.dev-live.json", "T0-06a");
    const bad = baseline.filter(violates);
    // EV-226-dev-live-20261202T0443 recorded 9 of 12 dialogue outputs altered or restyled, all committed under G1 alone.
    expect(bad).toHaveLength(9);
    for (const p of bad) expect(checkTreatment(p.response, live(p).input).verdict).toMatchObject({ pass: false, guard: "G3" });
    for (const p of baseline.filter((x) => !violates(x))) expect(checkTreatment(p.response, live(p).input).verdict.pass).toBe(true);
  });

  it("T0-06's own capture: each recorded output still gets the verdict it was recorded with, and none that changed dialogue passed", () => {
    const captured = recordings("packages/testing/recordings/treatment-draft.T0-06.dev-live.json", "T0-06");
    expect(captured.some(violates)).toBe(true);
    for (const p of captured) {
      const pure = checkTreatment(p.response, live(p).input).verdict;
      const recorded = live(p).verdict!;
      // The recorded verdict also carries G4 and G7 from the settling path; the pure guards decide pass or refusal and why.
      expect(pure.pass === true ? recorded.pass !== false : recorded).toEqual(pure.pass === true ? true : pure);
      if (violates(p)) expect(pure).toMatchObject({ pass: false, guard: "G3" });
    }
  });
});
