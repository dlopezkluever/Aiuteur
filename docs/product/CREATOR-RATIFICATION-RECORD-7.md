# Aiuteur Wayfinder V2: Creator Ratification Record 7

Date: 2026-12-01. Source: a creator decision by Daniel Lopez-Kluever, creator and owner, on where live evidence runs before there are outside users. [Session thread](https://ampcode.com/threads/T-01a1f213-2fcc-7055-aaf4-654f3fa5eceb).

Status: **authoritative creator-decision source.** This record controls where it changes Records [1](CREATOR-RATIFICATION-RECORD.md) to [6](CREATOR-RATIFICATION-RECORD-6.md), an ADR or a current doc. Where it is silent, earlier decisions stand. The Product Constitution remains above all records. **No Constitution amendment is made or required.** The Constitution does not mention environments.

Identifiers: dev-live **DL7.1–DL7.7**, staging deferral **SD7.1–SD7.4**.

## 1. Why

The build has no users. The plan required a persistent staging deployment (#107) before any live LLM or image evidence could be captured (#226, then #103). The T0 exit (#118) and so every slice (VS1 onward) also waited on deploy, backups and operator alerts (#107, #115, #116). That put hosting work ahead of building the product. The creator chose to build the product first and stand up the platform before the first outside user.

An earlier agent proposal to move #103's evidence later in time was rejected (`change-records/AMEND-T0-06-evidence-timing.md` on `ticket/103-t0-06`). This record does not revive it. **No evidence moves later in time and no evidence standard is weakened.** Only the place where live evidence is first captured changes. Where a dev-live capture is weaker than the staging check it stands in for, the staging check still runs before BAR (DL7.6, DL7.7), so the original standard is met in full before any promotion or invitation.

## 2. dev-live: live evidence without a server

- **DL7.1 A fifth environment value, `dev-live`.** It runs on a developer machine or an Amp orb, with a local Postgres, a local `BlobStore` and synthetic data only. It is not a host and costs nothing beyond provider usage. **The dev-live boot guard refuses to start** when the database or blob-store endpoint is not on the local machine (loopback or a local socket), so a stray `DATABASE_URL` can never point a real-key process at staging or production data.
- **DL7.2 Switched on deliberately.** A process is `dev-live` only when `AIUTEUR_ENV=dev-live` is set explicitly. It is never a default and is never inferred. Real keys are read from the gitignored file `.env.dev-live`, never from a tracked file. Only the value-free `.env.dev-live.example` is tracked, and the secret scan fails on any other tracked `.env.dev-live*` file and on any value in the example. The full F2 rule the composition root implements:

  | Environment | Real provider keys | Fake Offerings, `Mailer`, `BlobStore` |
  |---|---|---|
  | `local` | Refused | Allowed |
  | `ci` | Refused | Allowed |
  | `dev-live` | Allowed (only as DL7.4 permits) | Allowed |
  | `staging` | Allowed | Allowed |
  | `production` | Allowed | Refused |

- **DL7.3 Its own keys, with a provider-side hard limit.** Each provider key used in dev-live is created for dev-live only and is never shared with staging or production (SC5 extends to dev-live). Before first use, a hard spend limit or prepaid balance is set **in the provider's own dashboard** (SC7 applies to dev-live, recorded in the evidence record). The in-app cap alone is not enough: a retry loop or stuck worker on an unattended machine must hit a wall the app cannot bypass.
- **DL7.4 Real transports only for the capped Accounts.** The smoke Account and the eval Account, with their caps, exist in dev-live and are bounded by the ordinary `spend.admit` (VERIFICATION §7.2), exactly as they would be on staging. **They are the only route to a real transport.** In dev-live a real Offering dispatches only for the smoke and eval Accounts; every other Account is served by fakes, so ordinary clicking in a dev-live session never spends money. This is staging's "fakes by default, real Offerings only through capped test keys" rule, applied to dev-live.
- **DL7.5 Dev-live evidence counts.** Until staging exists, every live check the docs place "on staging" before BAR may run in dev-live instead: recorded proposals (VERIFICATION §3.5), VC13 live smoke and probes, VC14 sampling, the T0a live run with the inspector equal to the wire capture, the T0b real kill-the-worker run and cross-Account signed-link refusal, and the T0c video live smoke. Each evidence record names its `environment`. A recorded proposal's `source.kind` is `"staging"` or `"dev-live"`. The standards of VERIFICATION §3.5, §3.4 and §7.1 are otherwise unchanged.
- **DL7.6 Not for promotion; re-run on staging at BAR.** Dev-live evidence unblocks merges and the T0 exit. It never promotes a digest. Production promotion reads staging evidence only (VERIFICATION §9, OPERATIONAL-BASELINE §4.2). Before the first production promotion (BAR), these are **re-run on staging from the digest being promoted**, and the dev-live records do not count towards them:
  - VC13 live smoke (and the conformance probes) for every Offering in a default chain;
  - the T0a live run, including the inspector equal to the wire capture;
  - the T0b live run, including the real kill-the-worker run and the cross-Account signed-link refusal;
  - the T0c video live smoke.
- **DL7.7 Hosted-platform checks run on staging.** Some checks are weaker in dev-live than on a host: a signed-link refusal against a local `BlobStore` is not a refusal by the real object store, and a wire capture on a developer machine does not exercise the hosted network path. These checks are re-run on staging as part of BAR, and each BAR evidence record names `environment: staging`:
  - cross-Account signed-link refusal on the real object store;
  - inspector equal to the wire capture from the hosted `web` and `worker`;
  - every deploy-path check: migrations under `owner`, previous-image compatibility smoke, rolling deploy, rollback by digest, webhooks registered with the staging callback URL, the heartbeat, and the secret canary on the deployed processes.

## 3. Staging deferred to before the first outside user

- **SD7.1 Moved out of T0.** The T0d leg (BUILD-SEQUENCE §1.2: deploy by digest and rollback, the backup floor and restore rehearsal, the operator minimum, alerts and the secret canary) is no longer T0 exit evidence. Tickets **#107 (T0-10)**, **#115 (T0-18)** and **#116 (T0-19)** keep their scope and acceptance criteria and become prerequisites of **BAR** (#189, BAR closure and first production promotion), not of the T0 exit (#118).
- **SD7.2 The gate that still binds.** No creator other than the owner is invited until staging is running from one digest with rollback, the backup floor is in place, the operator minimum and the secret canary are green, the DL7.6 and DL7.7 re-runs on staging are recorded, and BAR §2.3 holds. Record 2 P12.2 is unchanged.
- **SD7.3 Where staging runs.** Staging is stood up on the existing single VPS (`aiuteur-staging-1`) when SD7.1's tickets are worked. No other server is bought for staging, and no server is bought for production before BAR item 5.
- **SD7.4 Recommended, not a gate.** Once #107's image definition exists on `main`, the required pipeline should build the image (without deploying) on every merge, so container problems surface as they are introduced instead of at launch.

## 4. What the creator accepted

- Deploy, container and migration-on-a-live-host problems are found later, at the BAR approach, not during T0. A day or two of deployment work is expected then.
- There is no deploy or rollback rehearsal before BAR. With no users this is a cheap trade.
- Live runs happen twice: once in dev-live during the build, and again on staging at BAR (DL7.6, DL7.7). The second run is a small, capped spend.
- Unattended live runs from a developer machine are bounded only by the provider-side limit and the in-app caps (DL7.3, DL7.4).

## 5. Consumers

- Docs updated in place: [BUILD-SEQUENCE](../architecture/BUILD-SEQUENCE.md) §1.2, §2.3, §3; [OPERATIONAL-BASELINE](../architecture/OPERATIONAL-BASELINE.md) §1, §3.4, §4.1; [VERIFICATION-AND-OBSERVABILITY](../architecture/VERIFICATION-AND-OBSERVABILITY.md) §1, §3.2, §3.4, §3.5, §12; [GLOSSARY](../../GLOSSARY.md) (Live smoke, Recorded proposal, Dev-live); [README](../README.md) authority order.
- Done here: `.env.dev-live*` is gitignored except the value-free `.env.dev-live.example`, and the secret scan (`tools/verify`) fails on a tracked dev-live env file or on any value in the example.
- Code (ticket work, not done here): `ENVIRONMENTS` in `packages/contract/src/generation.ts` gains `dev-live`; the F2 boot guard implements the DL7.2 matrix and the DL7.1 local-endpoint refusal; dispatch implements DL7.4; `RecordedProposal.source` accepts `dev-live`. **#226 (T0-06a)** owns this, together with its real text adapter and capture runner.
- Issue edges: #226 is no longer blocked by #107; **#108 is no longer blocked by #107**; #118 is no longer blocked by #115 or #116; #189 is blocked by #107, #115 and #116. Without the #108 change, #108 → #112 → #118 would still hold the T0 exit on staging.
- Issue text: the **titles and bodies** of #226, #103, #108, #112, #114 and #118 are edited to match this Record (dev-live in place of staging for capture, the DL7.2 matrix, `source.kind` `"staging"` or `"dev-live"`, #118's prerequisites without T0-18 and T0-19), and #189's body gains the DL7.6 and DL7.7 re-runs. Comments alone are not enough. #107, #115 and #116 note that they now gate BAR, not the T0 exit.
