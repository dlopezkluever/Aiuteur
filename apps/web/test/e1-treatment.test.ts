import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { afterAll, beforeAll, expect, it } from "vitest";
import { generationReadSchema, projectSchema, redeemedInvitationSchema, renderedRequestSchema, treatmentOptionListSchema, treatmentPreviewSchema } from "@aiuteur/contract";
import { canonicalJson, sha256 } from "@aiuteur/providers";
import type { Caps } from "@aiuteur/spend";
import { GP_S_PROPOSALS, GP_S_SOURCE_TEXT } from "@aiuteur/testing";
import { freshDatabase } from "../../../packages/api/test/database.ts";
import { composeCi } from "../src/composition/ci.ts";
import { serveWeb } from "../src/server.ts";

// VC9, the E1 Treatment step of T0a (T0-09): paste -> Draft Treatment (priced) -> the Option arrives -> inspect -> Choose, in
// a real browser against the built client, the real API on real Postgres and the fake text provider replaying GP-S's
// recorded proposal. Seed boundary: an invited creator, signed in, with a new project (E1's earlier steps are T0-08's).
// Also: an over-cap click shows the refusal and creates nothing; the inspector equals the wire capture (Package P1); the
// test-provider mark on the Option and the inspector header (VERIFICATION §3.2 line 6); reload; a stale client.
const password = "Paper-crane-lighthouse-98!";
const artifacts = process.env["E1_ARTIFACTS"];
let database: Awaited<ReturnType<typeof freshDatabase>>;
let ci: Awaited<ReturnType<typeof composeCi>>;
let web: Awaited<ReturnType<typeof serveWeb>>;
let browser: Browser;
let build: string;
let origin: string;
/** The creator's daily cap, changed by the test between clicks (the Settings screen that raises it is not built in T0). */
let dailyCap: number | null = null;
const caps = (): Caps => ({ creator: { dailyMicros: dailyCap, monthlyMicros: null, perActionMicros: null }, ceiling: { dailyMicros: null, monthlyMicros: null } });

const freePort = () => new Promise<number>((resolve) => { const s = createServer().listen(0, "localhost", () => { const port = (s.address() as { port: number }).port; s.close(() => resolve(port)); }); });

beforeAll(async () => {
  build = mkdtempSync(join(tmpdir(), "web-build-"));
  execFileSync("pnpm", ["--filter", "@aiuteur/client", "exec", "vite", "build", "--outDir", build, "--emptyOutDir", "--logLevel", "error"], { stdio: "pipe" });
  const port = await freePort();
  origin = `http://localhost:${port}`;
  database = await freshDatabase();
  ci = await composeCi({ databaseUrl: database.url, origin, proposals: GP_S_PROPOSALS, caps });
  web = await serveWeb({ api: ci.fetch, staticDir: build, port });
  browser = await chromium.launch();
}, 120_000);
afterAll(async () => { await browser?.close(); await web?.close(); await ci?.close(); await database?.close(); if (build) rmSync(build, { recursive: true, force: true }); });

async function shot(page: Page, name: string) { if (artifacts) await page.screenshot({ path: join(artifacts, `${name}.png`), fullPage: true }); }
const command = { "content-type": "application/json", "x-aiuteur-command": "1" };

/** The seed: an invited creator signed in inside this browser context, with one new project. */
async function seed(context: BrowserContext) {
  const email = `${randomUUID()}@example.test`;
  const token = ci.ids.token();
  await ci.identity.issue({ tokenHash: createHash("sha256").update(token).digest("hex"), email, at: ci.clock.now(), expiresAt: ci.clock.now() + 600_000, issuedBy: null, auditId: ci.ids.uuid() });
  const headers = { ...command, origin };
  const redeemed = await context.request.post(`${origin}/api/invitations/redeem`, { headers, data: { token, email, name: "Synthetic creator", password } });
  const { accountId } = redeemedInvitationSchema.parse(await redeemed.json());
  expect((await context.request.post(`${origin}/api/auth/sign-in/email`, { headers, data: { email, password } })).status()).toBe(200);
  const project = projectSchema.parse(await (await context.request.post(`${origin}/api/studios/${accountId}/projects`, { headers: { ...headers, "idempotency-key": randomUUID() }, data: {} })).json()).projectId;
  // A cap needs the Account's calendar (BUSINESS §6.1); there is no Settings screen yet, so the seed sets it.
  await database.inspect.query("UPDATE accounts.settings SET payload = payload || '{\"timeZone\": \"America/Chicago\"}'::jsonb WHERE account_id = $1 AND key = 'studio'", [accountId]);
  return { accountId, project, base: `${origin}/api/studios/${accountId}/projects/${project}` };
}
type Seeded = Awaited<ReturnType<typeof seed>>;
/** The read model the Treatment page displays, fetched with the browser's own session. */
const options = async (context: BrowserContext, s: Seeded) => treatmentOptionListSchema.parse(await (await context.request.get(`${s.base}/treatment-options`)).json()).options;
const generations = async (s: Seeded) => Number((await database.inspect.query("SELECT count(*) AS n FROM accounts.generation WHERE account_id = $1", [s.accountId])).rows[0].n);
/** A displayed dollar figure, read back as micro-units. */
const micros = (text: string | null) => Math.round(Number(/^\$(\d+\.\d+)$/.exec(text ?? "")?.[1]) * 1_000_000);

/** The Rendered request exactly as the inspector displays it, rebuilt from the DOM alone. */
const inspected = (page: Page) => page.getByTestId("inspector").evaluate((el) => ({
  textParts: [...el.querySelectorAll("[data-testid=request-part]")].map((li) => ({
    layerKey: li.querySelector("[data-testid=part-layer]")!.textContent, text: li.querySelector("[data-testid=part-text]")!.textContent, layerDigest: li.querySelector("[data-testid=part-digest]")!.textContent,
  })),
  mediaParts: el.querySelector("[data-testid=request-media]") ? null : [],
  parameters: Object.fromEntries([...el.querySelectorAll("[data-testid=request-parameter]")].map((tr) => [tr.querySelector("th")!.textContent, JSON.parse(tr.querySelector("td")!.textContent!)])),
  rewrites: [...el.querySelectorAll("[data-testid=request-rewrite]")].map((code) => code.textContent),
}));

it("E1 T0a Treatment: a priced Draft Treatment refused over the cap creates nothing; then the Option arrives, is inspected (shown equals sent) and chosen; reload and a stale client", async () => {
  const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
  const s = await seed(context);
  const page = await context.newPage();

  // Paste on the Input screen, then go to Treatment through the project nav.
  await page.goto(`${origin}/projects/${s.project}/input`);
  await page.getByLabel("Paste or type").fill(GP_S_SOURCE_TEXT);
  await page.getByRole("button", { name: "Add to project" }).click();
  await page.getByTestId("source-text").waitFor();
  await page.getByRole("navigation", { name: "Project" }).getByRole("link", { name: "Treatment" }).click();
  await page.getByRole("heading", { name: "Treatment", exact: true }).waitFor();
  await page.getByText("No options yet.").waitFor();

  // The price on the control is the server's estimate, each bound shown at the fourth decimal and never below it.
  const sourceId = (await database.inspect.query("SELECT object_id FROM accounts.object WHERE account_id = $1 AND kind = 'source-material'", [s.accountId])).rows[0].object_id as string;
  const preview = treatmentPreviewSchema.parse(await (await context.request.get(`${s.base}/source-material/${sourceId}/treatment-preview`)).json());
  // Token-priced text is a range: the output length is only bounded (BUSINESS §4.2). Admission tests the upper bound.
  if (preview.result !== "ready" || preview.estimate.form !== "range") throw new Error(`expected a range price, got ${JSON.stringify(preview)}`);
  const { minMicros, maxMicros: estimate } = preview.estimate;
  const price = (await page.getByTestId("draft-price").textContent()) ?? "";
  const [low, high] = price.split("–").map(micros) as [number, number];
  for (const [bound, server] of [[low, minMicros], [high, estimate]] as const) {
    expect(bound).toBeGreaterThanOrEqual(server);
    expect(bound - server).toBeLessThan(100);
  }
  await shot(page, "1-treatment-priced");

  // Over the cap: the click is refused before anything exists. No Generation, nothing sent, no Option.
  dailyCap = estimate - 1;
  await page.getByTestId("draft").click();
  const refusal = page.getByTestId("draft-refusal");
  await refusal.waitFor();
  const refused = await refusal.textContent();
  expect(refused).toContain("daily spending cap");
  // What is left is the server's remainder (cap − committed = estimate − 1), never rounded up.
  const left = micros(/(\$[\d.]+) is left/.exec(refused ?? "")?.[1] ?? null);
  expect(left).toBeLessThanOrEqual(estimate - 1);
  expect(estimate - 1 - left).toBeLessThan(100);
  expect(await page.getByRole("button", { name: /Start/ }).count()).toBe(0); // a cap breach offers no Start (BUSINESS §6.1)
  expect(await generations(s)).toBe(0);
  expect(ci.transport.control.sentWireBodies()).toHaveLength(0);
  expect(await options(context, s)).toEqual([]);
  await page.getByText("No options yet.").waitFor();
  await shot(page, "2-over-cap-refused");
  await page.getByRole("button", { name: "Not now" }).click();
  expect(await refusal.count()).toBe(0);

  // Within the cap: the Option arrives on the same page, with the test-provider mark.
  dailyCap = estimate;
  await page.getByTestId("draft").click();
  await page.getByTestId("option").waitFor();
  const [option] = await options(context, s);
  expect(option).toMatchObject({ sequence: 1, chosen: false, testProvider: true });
  expect(option!.document.blocks.every((block) => block.kind === "paragraph")).toBe(true);
  const blocks = option!.document.blocks.map((block) => block.kind === "paragraph" ? block.fields.text.map((r) => r.text).join("") : "");
  expect(await page.getByTestId("option-document").locator("p").allTextContents()).toEqual(blocks);
  expect(await page.getByTestId("option").getByTestId("test-provider-mark").allTextContents()).toEqual(["Test provider"]);
  expect(await generations(s)).toBe(1);
  await shot(page, "3-option-arrived");

  // The inspector, on demand: shown equals sent (Package P1). The DOM is compared with the bytes the provider received.
  await page.getByRole("button", { name: "Inspect request" }).click();
  await page.getByTestId("inspector").waitFor();
  const generation = generationReadSchema.parse(await (await context.request.get(`${s.base}/generations/${option!.generationId}`)).json());
  const sent = ci.transport.control.sentWireBodies().filter((entry) => entry.generationId === generation.generationId);
  expect(sent).toHaveLength(1);
  const wire = new TextDecoder().decode(sent[0]!.body);
  const displayed = await inspected(page);
  expect(canonicalJson(renderedRequestSchema.parse(displayed))).toBe(wire);
  expect(displayed.textParts.length).toBeGreaterThan(1);
  expect(await page.getByTestId("inspector-digest").textContent()).toBe(sha256(wire));
  expect(await page.getByTestId("inspector-digest").textContent()).toBe(generation.digest);
  expect(await page.getByTestId("package-layer").count()).toBe(generation.package.layers.length);
  expect(await page.getByTestId("inspector-estimate").textContent()).toBe(price);
  expect(await page.getByTestId("inspector").locator("header").getByTestId("test-provider-mark").allTextContents()).toEqual(["Test provider"]);
  await shot(page, "4-inspector");

  // A second tab opened now still shows the Option unchosen.
  const stale = await context.newPage();
  await stale.goto(`${origin}/projects/${s.project}/treatment`);
  await stale.getByTestId("option").waitFor();
  expect(await stale.getByTestId("chosen").count()).toBe(0);

  // Choose: a Decision; the screen shows the server's answer.
  await page.getByRole("button", { name: "Choose this option" }).click();
  await page.getByTestId("chosen").waitFor();
  const chosen = await options(context, s);
  expect(chosen).toEqual([{ ...option, chosen: true }]);
  expect((await database.inspect.query("SELECT count(*) AS n FROM accounts.decision WHERE account_id = $1 AND object_id = $2 AND type = 'choose'", [s.accountId, option!.objectId])).rows[0].n).toBe("1");
  await shot(page, "5-chosen");

  // Reload: the same read model and the same screen; nothing was held by the client.
  await page.reload();
  await page.getByTestId("chosen").waitFor();
  expect(await options(context, s)).toEqual(chosen);
  expect(await page.getByTestId("option").getByTestId("test-provider-mark").count()).toBe(1);
  expect(await page.getByRole("button", { name: "Choose this option" }).count()).toBe(0);
  await shot(page, "6-after-reload");

  // Stale client: the second tab never heard of the choice. Its Draft click over the cap is refused, creates nothing,
  // and the tab re-renders from the server: the Option now shows as chosen without a reload.
  dailyCap = 1;
  await stale.getByTestId("draft").click();
  await stale.getByTestId("draft-refusal").waitFor();
  await stale.getByTestId("chosen").waitFor({ timeout: 5_000 });
  expect(await generations(s)).toBe(1);
  expect(ci.transport.control.sentWireBodies()).toHaveLength(1);
  expect(await options(context, s)).toEqual(chosen);
  await shot(stale, "7-stale-client-refused");
  await context.close();
});
