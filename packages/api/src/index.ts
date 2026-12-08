import { Hono } from "hono";
import { AccountRefusal, type Accounts } from "@aiuteur/accounts";
import { attachReferenceSchema, changePresenceSchema, createCharacterSchema, createShotSchema, entityOutcomeSchema, mediaLinkSchema, referenceOutcomeSchema, requestUploadSchema, uploadSchema, type EntityOutcome, accountIdSchema, changeRoleSchema, chooseOutcomeSchema, draftTreatmentResultSchema, draftTreatmentSchema, generationIdSchema, type Initiation, commitOutcomeSchema, idempotencyKeySchema, errorSchema, objectIdSchema, pasteSchema, projectIdSchema, projectSchema, type CommitOutcome, issueInvitationSchema, recoveryCompleteSchema, recoveryCompletedSchema, recoveryRequestSchema, recoveryRequestedSchema, redeemInvitationSchema, redeemedInvitationSchema, ROUTES, sessionSchema, treatmentPreviewSchema } from "@aiuteur/contract";
import type { Views } from "@aiuteur/views";
import { IdempotencyKeyReused, type Workflows } from "@aiuteur/workflows";

type Context = import("hono").Context;
const respond = (c: Context, result: object | null) => result ? c.json(result) : c.json(errorSchema.parse({ code: "not-found" }), 404);
/** One of the five write-gate results as an HTTP answer. Anything but Applied changed no Revision. */
function outcome(c: Context, result: CommitOutcome) {
  if (result.result === "Applied") return c.json(commitOutcomeSchema.parse(result), result.appended ? 201 : 200);
  // An unknown project or object answers exactly as every other absent id does (G1).
  if (result.result === "Refused") return result.reason === "not-found" ? c.json(errorSchema.parse({ code: "not-found" }), 404) : c.json(commitOutcomeSchema.parse(result), 422);
  return c.json(commitOutcomeSchema.parse(result), 409);
}

/** A write-gate result on a Character or Shot. A refused unknown id answers exactly as an absent one (G1). */
function entity(c: Context, result: EntityOutcome, created: boolean) {
  if (result.result === "Applied") return c.json(entityOutcomeSchema.parse(result), created && result.appended ? 201 : 200);
  if (result.result === "Refused") return result.reason === "not-found" ? c.json(errorSchema.parse({ code: "not-found" }), 404) : c.json(entityOutcomeSchema.parse(result), 422);
  return c.json(entityOutcomeSchema.parse(result), 409);
}

/**
 * The only place an Initiation is made (R6): from an authenticated, scoped request, its idempotency key (the client's
 * action id) and a fresh request id. Nothing else can call `execute`.
 */
function initiate(scope: { accountId: string; creatorId: string }, actionId: string, requestId: string, at: number): Initiation {
  return Object.freeze({ accountId: scope.accountId, creatorId: scope.creatorId, actionId, requestId, at: new Date(at).toISOString() }) as unknown as Initiation;
}

export function createApi(options: { accounts: Accounts; views: Views; workflows: Workflows; handleAuth(request: Request): Promise<Response>; origin: string;
  /** Request ids and the request time, for the Initiation (the first link of the trace). */
  requestId(): string; now(): number;
  /** The caller's network address as the deployment's trusted edge reports it; never read from client-controlled headers here. */
  clientAddress(request: Request): string;
  /**
   * An exception that is not one of our own refusals, with the request's correlation id, for the ErrorSink. Best effort:
   * a reporter that throws or rejects changes nothing, and the caller still gets the neutral 500.
   */
  onUnexpectedError?(error: unknown, request: { requestId: string }): void | Promise<void> }) {
  const api = new Hono();
  // One correlation id per request, minted on first use: the Initiation and any error report carry the same one.
  const requestIds = new WeakMap<Request, string>();
  const requestIdOf = (c: Context) => requestIds.get(c.req.raw) ?? (requestIds.set(c.req.raw, options.requestId()), requestIds.get(c.req.raw)!);
  api.notFound((c) => c.json(errorSchema.parse({ code: "not-found" }), 404));
  api.onError((error, c) => {
    if (error instanceof IdempotencyKeyReused) return c.json(errorSchema.parse({ code: "idempotency-key-reused" }), 422);
    if (error instanceof AccountRefusal) {
      if (error.code === "rate-limited") return c.json(errorSchema.parse({ code: error.code }), 429, { "retry-after": String(error.retryAfterSeconds ?? 1) });
      return c.json(errorSchema.parse({ code: error.code }), error.code === "unauthenticated" ? 401 : 403);
    }
    try { void Promise.resolve(options.onUnexpectedError?.(error, { requestId: requestIdOf(c) })).catch(() => undefined); } catch { /* reporting must not change the answer */ }
    return c.json(errorSchema.parse({ code: "internal-error" }), 500);
  });
  for (const route of ROUTES) api.on(route.method, route.path, async (c) => {
    if (route.method === "POST" && (c.req.header("origin") !== options.origin || c.req.header("x-aiuteur-command") !== "1")) {
      return c.json(errorSchema.parse({ code: "forbidden" }), 403);
    }
    const address = options.clientAddress(c.req.raw);
    if (route.access === "auth") {
      if (route.path === "/api/auth/sign-in/email") {
        // The API contract is JSON. Sign-in is forwarded only when its email was read and counted,
        // so no other encoding Better Auth might parse can skip the per-email limit.
        const json = c.req.header("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json";
        const body: unknown = json ? await c.req.raw.clone().json().catch(() => null) : null;
        const email = body && typeof body === "object" && "email" in body && typeof body.email === "string" ? body.email : null;
        if (email === null) return c.json(errorSchema.parse({ code: "invalid-request" }), 400);
        await options.accounts.attempt("signIn", address, email);
      }
      return options.handleAuth(c.req.raw);
    }
    const body: unknown = route.method === "POST" ? await c.req.json().catch(() => null) : null;
    if (route.access === "invitation") {
      const parsed = redeemInvitationSchema.safeParse(body);
      if (!parsed.success) return c.json(errorSchema.parse({ code: "invalid-request" }), 400);
      await options.accounts.attempt("redemption", address, parsed.data.email);
      const scope = await options.accounts.redeemInvitation(parsed.data);
      return c.json(redeemedInvitationSchema.parse({ accountId: scope.accountId }), 201);
    }
    if (route.access === "recovery") {
      if (route.path === "/api/recovery/request") {
        const parsed = recoveryRequestSchema.safeParse(body);
        if (!parsed.success) return c.json(errorSchema.parse({ code: "invalid-request" }), 400);
        await options.accounts.attempt("recovery", address, parsed.data.email);
        await options.accounts.requestRecovery(parsed.data.email);
        return c.json(recoveryRequestedSchema.parse({ status: "accepted" }), 202);
      }
      const parsed = recoveryCompleteSchema.safeParse(body);
      if (!parsed.success) return c.json(errorSchema.parse({ code: "invalid-request" }), 400);
      await options.accounts.attempt("recovery", address, null);
      await options.accounts.completeRecovery(parsed.data);
      return c.json(recoveryCompletedSchema.parse({ status: "recovered" }), 200);
    }
    const subject = await options.accounts.authenticate(c.req.raw.headers);
    if (!subject) throw new AccountRefusal("unauthenticated");
    const scope = await options.accounts.resolveScope(subject);
    if (!scope) throw new AccountRefusal("unauthenticated");
    if (route.access === "session") return c.json(sessionSchema.parse({ accountId: scope.accountId }));
    if (route.access === "operator") {
      const parsed = issueInvitationSchema.safeParse(body);
      if (!parsed.success) return c.json(errorSchema.parse({ code: "invalid-request" }), 400);
      return c.json(await options.accounts.issueInvitation(subject, parsed.data.email), 201);
    }
    // Every scoped path answers the same 404 for another Account's ids and for absent ones.
    const notFound = () => c.json(errorSchema.parse({ code: "not-found" }), 404);
    const id = accountIdSchema.safeParse(c.req.param("accountId"));
    if (!id.success || id.data !== scope.accountId) return notFound();
    const project = projectIdSchema.safeParse(c.req.param("projectId") ?? "");
    const object = objectIdSchema.safeParse(c.req.param("objectId") ?? "");
    const sequence = Number(c.req.param("sequence"));
    const key = `${route.method} ${route.path}`;
    if (key === "GET /api/studios/:accountId") return respond(c, await options.views.studio(scope, id.data));
    if (key === "GET /api/studios/:accountId/projects") return respond(c, await options.views.projects(scope, id.data));
    if (key === "POST /api/studios/:accountId/projects") return c.json(projectSchema.parse(await options.workflows.createProject(scope)), 201);
    if (!project.success) return notFound();
    if (key === "GET /api/studios/:accountId/projects/:projectId/source-material") return respond(c, await options.views.input(scope, project.data));
    if (key === "POST /api/studios/:accountId/projects/:projectId/source-material") {
      const parsed = pasteSchema.safeParse(body);
      const idem = idempotencyKeySchema.safeParse(c.req.header("idempotency-key"));
      if (!parsed.success || !idem.success) return c.json(errorSchema.parse({ code: "invalid-request" }), 400);
      return outcome(c, await options.workflows.paste(scope, project.data, idem.data, parsed.data.text));
    }
    if (key === "GET /api/studios/:accountId/projects/:projectId/generations/:generationId") {
      const generation = generationIdSchema.safeParse(c.req.param("generationId") ?? "");
      return generation.success ? respond(c, await options.views.generation(scope, project.data, generation.data)) : notFound();
    }
    // T0-12: uploads, Characters and Shots. Every id is resolved under the Scope below this line.
    const keyed = () => idempotencyKeySchema.safeParse(c.req.header("idempotency-key"));
    const invalid = () => c.json(errorSchema.parse({ code: "invalid-request" }), 400);
    if (key === "POST /api/studios/:accountId/projects/:projectId/uploads") {
      if (!requestUploadSchema.safeParse(body).success) return invalid();
      const upload = await options.workflows.requestUpload(scope, project.data);
      return upload ? c.json(uploadSchema.parse(upload), 201) : notFound();
    }
    if (key === "GET /api/studios/:accountId/projects/:projectId/characters") return respond(c, await options.views.characters(scope, project.data));
    if (key === "POST /api/studios/:accountId/projects/:projectId/characters") {
      const parsed = createCharacterSchema.safeParse(body);
      const idem = keyed();
      if (!parsed.success || !idem.success) return invalid();
      return entity(c, await options.workflows.createCharacter(scope, project.data, idem.data, parsed.data.name), true);
    }
    if (key === "GET /api/studios/:accountId/projects/:projectId/shots") return respond(c, await options.views.shots(scope, project.data));
    if (key === "POST /api/studios/:accountId/projects/:projectId/shots") {
      const parsed = createShotSchema.safeParse(body);
      const idem = keyed();
      if (!parsed.success || !idem.success) return invalid();
      return entity(c, await options.workflows.createShot(scope, project.data, idem.data, parsed.data.action, parsed.data.presence), true);
    }
    if (!object.success) return notFound();
    if (key === "GET /api/studios/:accountId/projects/:projectId/characters/:objectId") return respond(c, await options.views.character(scope, project.data, object.data));
    if (key === "POST /api/studios/:accountId/projects/:projectId/characters/:objectId/reference") {
      const parsed = attachReferenceSchema.safeParse(body);
      const idem = keyed();
      if (!parsed.success || !idem.success) return invalid();
      const result = await options.workflows.attachReference(scope, project.data, object.data, idem.data, parsed.data.uploadId);
      if (result.result === "Applied") return c.json(referenceOutcomeSchema.parse(result), 201);
      if (result.result === "Refused") return result.reason === "not-found" ? notFound() : c.json(referenceOutcomeSchema.parse(result), 422);
      return c.json(referenceOutcomeSchema.parse(result), 409);
    }
    if (key === "GET /api/studios/:accountId/projects/:projectId/characters/:objectId/reference/view") {
      const link = await options.workflows.referenceLink(scope, project.data, object.data);
      // A signed URL is a bearer credential: never cached, never stored, never logged (G5).
      return link ? c.json(mediaLinkSchema.parse(link), 200, { "cache-control": "no-store" }) : notFound();
    }
    if (key === "GET /api/studios/:accountId/projects/:projectId/shots/:objectId") return respond(c, await options.views.shot(scope, project.data, object.data));
    if (key === "POST /api/studios/:accountId/projects/:projectId/shots/:objectId/presence") {
      const parsed = changePresenceSchema.safeParse(body);
      const idem = keyed();
      if (!parsed.success || !idem.success) return invalid();
      return entity(c, await options.workflows.changePresence(scope, project.data, object.data, idem.data, parsed.data.base, parsed.data.presence), false);
    }
    if (key === "POST /api/studios/:accountId/projects/:projectId/source-material/:objectId/treatment-drafts") {
      const parsed = draftTreatmentSchema.safeParse(body);
      const idem = idempotencyKeySchema.safeParse(c.req.header("idempotency-key"));
      if (!parsed.success || !idem.success) return c.json(errorSchema.parse({ code: "invalid-request" }), 400);
      const initiation = initiate(scope, idem.data, requestIdOf(c), options.now());
      const result = await options.workflows.execute(initiation, "treatment.draft", { projectId: project.data, objectId: object.data, ...parsed.data });
      if (!result) return notFound();
      return c.json(draftTreatmentResultSchema.parse(result), result.result === "generation" ? 201 : result.result === "already-generating" ? 409 : 422);
    }
    if (key === "GET /api/studios/:accountId/projects/:projectId/treatment-options/:objectId") return respond(c, await options.views.treatmentOption(scope, project.data, object.data));
    if (key === "POST /api/studios/:accountId/projects/:projectId/treatment-options/:objectId/choose") {
      const idem = idempotencyKeySchema.safeParse(c.req.header("idempotency-key"));
      if (!idem.success) return c.json(errorSchema.parse({ code: "invalid-request" }), 400);
      const result = await options.workflows.chooseTreatmentOption(scope, project.data, object.data, idem.data);
      if (result.result === "Applied") return c.json(chooseOutcomeSchema.parse(result), 201);
      if (result.result === "Refused") return result.reason === "not-found" ? notFound() : c.json(chooseOutcomeSchema.parse(result), 422);
      return c.json(chooseOutcomeSchema.parse(result), 409);
    }
    if (key === "GET /api/studios/:accountId/projects/:projectId/source-material/:objectId") return respond(c, await options.views.sourceMaterial(scope, project.data, object.data));
    if (key === "GET /api/studios/:accountId/projects/:projectId/source-material/:objectId/revisions/:sequence") {
      return Number.isInteger(sequence) && sequence >= 1 ? respond(c, await options.views.sourceMaterialRevision(scope, project.data, object.data, sequence)) : notFound();
    }
    if (key === "GET /api/studios/:accountId/projects/:projectId/source-material/:objectId/treatment-preview") {
      const found = await options.workflows.previewTreatment(scope, project.data, object.data);
      return respond(c, found && treatmentPreviewSchema.parse(found));
    }
    const parsed = changeRoleSchema.safeParse(body);
    const idem = idempotencyKeySchema.safeParse(c.req.header("idempotency-key"));
    if (!parsed.success || !idem.success) return c.json(errorSchema.parse({ code: "invalid-request" }), 400);
    return outcome(c, await options.workflows.changeRole(scope, project.data, object.data, idem.data, parsed.data.base, parsed.data.role));
  });
  return api;
}
