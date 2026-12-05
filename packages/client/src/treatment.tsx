import { useCallback, useEffect, useState } from "react";
import type { Block, DraftTreatmentResult, Estimate, GenerationRead, InputRead, TreatmentOptionRead, TreatmentPreview } from "@aiuteur/contract";
import { call, command } from "./api.ts";
import type { Navigate } from "./app.tsx";

type Source = InputRead["items"][number];
type Refusal = Exclude<DraftTreatmentResult, { result: "generation" }>;
const newAction = () => crypto.randomUUID();

/**
 * Money as the server stated it, in dollars to the fourth decimal (cents from $1). A price rounds up and what is left
 * under a cap rounds down, so neither reads more generous than the server's figure. The client formats; it computes no
 * price (MODULE §4 rule 2).
 */
function dollars(micros: number, round: "up" | "down" = "up") {
  const step = micros >= 1_000_000 ? 10_000 : 100;
  const rounded = (round === "up" ? Math.ceil(micros / step) : Math.floor(micros / step)) * step;
  return `$${(rounded / 1_000_000).toFixed(step === 100 ? 4 : 2)}`;
}
function priceText(estimate: Estimate) {
  if (estimate.form === "point") return dollars(estimate.amountMicros);
  if (estimate.form === "range") return `${dollars(estimate.minMicros)}–${dollars(estimate.maxMicros)}`;
  return "price unknown";
}
const CAP_NAMES = { daily: "daily", monthly: "monthly", action: "per-action" } as const;
/** What the creator reads when the server created nothing (BUSINESS §6: a cap offers no Start, only Not now here). */
function refusalText(refusal: Refusal) {
  switch (refusal.result) {
    case "cap-reached": return `This draft would go past your ${CAP_NAMES[refusal.cap]} spending cap, so it was not started. ${dollars(refusal.remainingMicros, "down")} is left under that cap.`;
    case "studio-limit": return "The studio has reached its spending limit for now, so this draft was not started. Try again later.";
    case "price-unknown": return "The price of this draft is unknown right now, so it was not started.";
    case "already-generating": return "A draft of this material is already in progress.";
    case "blocked": return "Your material is longer than the model can take, so nothing was sent.";
    case "unavailable": return "No model can draft a treatment right now, so nothing was sent.";
  }
}

/** A persistent mark on anything a test provider made (VERIFICATION §3.2 line 6). It reads only the read model's flag. */
const TestMark = ({ show }: { show: boolean }) => show ? <span className="test-mark" data-testid="test-provider-mark">Test provider</span> : null;

function BlockView({ block }: { block: Block }) {
  const text = (runs: readonly { text: string }[]) => runs.map((run) => run.text).join("");
  if (block.kind === "paragraph") return <p>{text(block.fields.text)}</p>;
  return (
    <p className="dialogue">
      <span className="speaker">{block.attrs.speaker}</span>
      {block.fields.delivery.length > 0 && <span className="delivery"> ({text(block.fields.delivery)})</span>}
      <br />{text(block.fields.line)}
    </p>
  );
}

/**
 * The on-demand inspector (NAVIGATION §4 ruling; GENERATION-PACKAGE §13): the Generation's stored Rendered request, its
 * Package layers, Fit and price, read from the Generation record. It shows the stored object; it compiles nothing.
 */
function Inspector({ generation }: { generation: GenerationRead }) {
  const { renderedRequest: request } = generation;
  const actual = generation.outcome?.actual;
  return (
    <section className="inspector" aria-label="Request inspector" data-testid="inspector">
      <header>
        <h3>What was sent</h3>
        <TestMark show={generation.testProvider} />
      </header>
      <dl className="facts">
        <dt>Model</dt><dd data-testid="inspector-model">{generation.effectiveModel.modelId} ({generation.effectiveModel.offeringId})</dd>
        <dt>Price shown</dt><dd data-testid="inspector-estimate">{priceText(generation.estimate)}</dd>
        <dt>Cost</dt><dd data-testid="inspector-actual">{!actual ? "not settled yet" : actual.form === "unknown" ? "not reported" : dollars(actual.amountMicros)}</dd>
        <dt>Request digest</dt><dd><code data-testid="inspector-digest">{generation.digest}</code></dd>
      </dl>
      <h4>Rendered request</h4>
      <ol className="parts">
        {request.textParts.map((part, index) => (
          <li key={index} data-testid="request-part">
            <div className="part-head"><code data-testid="part-layer">{part.layerKey}</code> <code className="digest" data-testid="part-digest">{part.layerDigest}</code></div>
            <pre data-testid="part-text">{part.text}</pre>
          </li>
        ))}
      </ol>
      {request.mediaParts.length > 0 && (
        <ul data-testid="request-media">
          {request.mediaParts.map((part) => <li key={part.position}>{part.position}: {part.role} <code>{part.mediaId}</code> <code>{part.contentHash}</code></li>)}
        </ul>
      )}
      <table className="parameters">
        <tbody>
          {Object.entries(request.parameters).map(([name, value]) => (
            <tr key={name} data-testid="request-parameter"><th scope="row">{name}</th><td><code>{JSON.stringify(value)}</code></td></tr>
          ))}
        </tbody>
      </table>
      <p className="aside">Provider rewrites: {request.rewrites.length === 0 ? "none" : request.rewrites.map((rewrite) => <code key={rewrite} data-testid="request-rewrite">{rewrite}</code>)}</p>
      <h4>Package layers</h4>
      <ol className="parts">
        {generation.package.layers.map((layer) => {
          const fit = generation.fit.layers.find((entry) => entry.key === layer.key);
          return (
            <li key={layer.key} data-testid="package-layer">
              <div className="part-head"><code>{layer.key}</code> · {layer.owner} · tier {layer.tier}{fit ? ` · ${fit.outcome}` : ""}</div>
              {layer.parts.map((part, index) => <pre key={index} title={part.provenance}>{part.text}</pre>)}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

function OptionCard({ option, params, disabled, onChoose }: { option: TreatmentOptionRead; params: Record<string, string>; disabled: boolean; onChoose(option: TreatmentOptionRead): Promise<void> }) {
  const [inspected, setInspected] = useState<GenerationRead | "loading" | "failed" | null>(null);
  const inspect = async () => {
    if (inspected !== null) { setInspected(null); return; }
    if (!option.generationId) return;
    setInspected("loading");
    const answer = await call("GET /api/studios/:accountId/projects/:projectId/generations/:generationId", { ...params, generationId: option.generationId });
    setInspected(answer.ok ? answer.value : "failed");
  };
  return (
    <li className="card option" data-object-id={option.objectId} data-testid="option">
      <div className="option-head">
        <span>Option, revision <span data-testid="sequence">{option.sequence}</span></span>
        <TestMark show={option.testProvider} />
        {option.chosen && <strong data-testid="chosen">Chosen</strong>}
      </div>
      <div className="document" data-testid="option-document">
        {option.document.blocks.map((block) => <BlockView key={block.id} block={block} />)}
      </div>
      <div className="meta">
        {!option.chosen && <button type="button" className="primary" disabled={disabled} onClick={() => void onChoose(option)}>Choose this option</button>}
        {option.generationId && <button type="button" aria-expanded={inspected !== null} onClick={() => void inspect()}>{inspected === null ? "Inspect request" : "Hide request"}</button>}
      </div>
      {inspected === "loading" && <p>Loading…</p>}
      {inspected === "failed" && <p className="error" role="alert">Could not load what was sent. Try again.</p>}
      {inspected !== null && typeof inspected === "object" && <Inspector generation={inspected} />}
    </li>
  );
}

/**
 * The T0 Treatment page: the priced Draft Treatment control, the Options as they arrive, Choose, and the inspector on
 * demand. Every figure shown (price, refusal, chosen, test-provider mark) is a value the server answered.
 */
export function TreatmentScreen({ accountId, projectId, navigate }: { accountId: string; projectId: string; navigate: Navigate }) {
  const [source, setSource] = useState<Source | null | "loading">("loading");
  const [preview, setPreview] = useState<TreatmentPreview | null>(null);
  const [options, setOptions] = useState<readonly TreatmentOptionRead[] | null>(null);
  const [pending, setPending] = useState<"draft" | "choose" | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const params = { accountId, projectId };

  const failed = useCallback((status: number) => {
    if (status === 401) window.location.assign("/");
    else if (status === 404) navigate("/", true);
    else setProblem("Could not load this project. Reload and try again.");
  }, [navigate]);
  const loadOptions = useCallback(async () => {
    const answer = await call("GET /api/studios/:accountId/projects/:projectId/treatment-options", { accountId, projectId });
    if (answer.ok) setOptions(answer.value.options); else failed(answer.status);
  }, [accountId, projectId, failed]);
  const load = useCallback(async () => {
    const input = await call("GET /api/studios/:accountId/projects/:projectId/source-material", { accountId, projectId });
    if (!input.ok) { failed(input.status); return; }
    // T0 drafts from the project's first Source Material (the compiler takes one; several sources are VS1's).
    const first = input.value.items[0] ?? null;
    setSource(first);
    if (first) {
      const priced = await call("GET /api/studios/:accountId/projects/:projectId/source-material/:objectId/treatment-preview", { accountId, projectId, objectId: first.head.objectId });
      setPreview(priced.ok ? priced.value : null);
      if (!priced.ok) setProblem("Could not price a draft right now. Reload and try again.");
    }
    await loadOptions();
  }, [accountId, projectId, failed, loadOptions]);
  useEffect(() => { void load(); }, [load]);

  /** A Generation still in progress is re-read until it settles; its Option then arrives from the list read model. */
  const settle = async (generation: GenerationRead) => {
    let current = generation;
    while (current.outcome === null) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const answer = await call("GET /api/studios/:accountId/projects/:projectId/generations/:generationId", { ...params, generationId: current.generationId });
      if (!answer.ok) break;
      current = answer.value;
    }
    if (current.outcome && current.outcome.outputs.length === 0) setProblem("That draft was not kept. Nothing was added; try again.");
  };

  const draft = async () => {
    if (source === null || source === "loading") return;
    setPending("draft"); setRefusal(null); setProblem(null);
    // One action id per click: each click is the creator's approval of one draft (BUSINESS §3).
    const answer = await command("POST /api/studios/:accountId/projects/:projectId/source-material/:objectId/treatment-drafts", { ...params, objectId: source.head.objectId }, {}, newAction());
    if (!answer.ok) setProblem("That draft did not start. Try again.");
    else if (answer.value.result === "generation") await settle(answer.value.generation);
    else setRefusal(answer.value);
    await loadOptions();
    setPending(null);
  };
  const choose = async (option: TreatmentOptionRead) => {
    setPending("choose"); setProblem(null);
    const answer = await command("POST /api/studios/:accountId/projects/:projectId/treatment-options/:objectId/choose", { ...params, objectId: option.objectId }, {}, newAction());
    if (!answer.ok || answer.value.result !== "Applied") setProblem("That choice was not accepted.");
    await loadOptions();
    setPending(null);
  };

  const price = preview?.result === "ready" ? priceText(preview.estimate) : null;
  return (
    <section>
      <h1>Treatment</h1>
      <p className="lead">Draft a short treatment from your material, then choose the one to build on.</p>
      {problem && <p className="error" role="alert">{problem}</p>}
      {source === "loading" ? <p>Loading…</p> : source === null ? (
        <p>Add your material in <a href={`/projects/${projectId}/input`} onClick={(e) => { e.preventDefault(); navigate(`/projects/${projectId}/input`); }}>Input</a> first.</p>
      ) : preview?.result === "blocked" ? (
        <p className="notice" role="status">Your material is longer than the model can take, so a draft cannot be sent.</p>
      ) : preview?.result === "unavailable" ? (
        <p className="notice" role="status">No model can draft a treatment right now.</p>
      ) : (
        <div className="draft">
          <button className="primary" type="button" data-testid="draft" disabled={pending !== null || preview === null} onClick={() => void draft()}>
            {pending === "draft" ? "Drafting…" : "Draft Treatment"}{price && <> · <span data-testid="draft-price">{price}</span></>}
          </button>
          {refusal && (
            <div className="ticket" role="alert" data-testid="draft-refusal">
              <p>{refusalText(refusal)}</p>
              <button type="button" onClick={() => setRefusal(null)}>Not now</button>
            </div>
          )}
        </div>
      )}
      <section aria-label="Treatment options">
        <h2>Options</h2>
        {options === null ? <p>Loading…</p> : options.length === 0 ? <p>No options yet.</p> : (
          <ul className="plain">
            {options.map((option) => <OptionCard key={option.objectId} option={option} params={params} disabled={pending !== null} onChoose={choose} />)}
          </ul>
        )}
      </section>
    </section>
  );
}
