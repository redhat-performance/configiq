# Open design questions

[Roadmap](README.md) · [Deployment and handoff](deployment.md) · [Hardware](hardware.md) · [Acceptance criteria](qualification.md)

Decisions are recorded in [the manifests ADR](../decisions/2026-12-22-aimanifests-service.md) and
[the renderer ADR](../decisions/2026-12-23-deployment-render-in-aimanifests.md). This page lists what
they leave open, and why a design that was proposed earlier was not adopted. Each question names what
would settle it.

## Requirements that hold whatever the design

These came from an earlier proposal for a dashboard-side cluster API. The API is not adopted (below),
but the requirements stand for any design.

- Keep the [capability handshake](../embedded-deployment.md#capability-handshake) and shared protocol.
  Validate the exact origin, source window, version, schema and correlation ID. A valid message
  identifies the channel, not a Kubernetes principal.
- Keep credentials out of the iframe, the sizing service, receipts and logs. Never accept a
  browser-supplied username, and never substitute a service account after a denial.
- Bind a review to a pinned recipe or a trusted evaluated result, the approved hardware revision and the
  exact object. Reject arbitrary manifests, URLs and privileged overrides. The hardware adapter cannot
  authorize deployment, and a material change invalidates a review.
- Recheck authorization at review, at submit and at status. Project discovery gives hints, never
  permission for a later call.

## Why there is no new cluster API yet

The proposal was a cluster-local service that the dashboard calls on the user's behalf, with durable
reviews and receipts. It was not adopted, for these reasons:

- It adds a second trust surface and puts the hardest security work first.
- It never settles how the caller reaches it. Each option has a cost the proposal did not price:
  forwarding the user's token makes the service hold user credentials; a service account that
  impersonates users can become any of them; a token review per request still handles the token.
- It makes the roadmap depend on the dashboard handing a plugin-owned service a caller credential.
- Writes already travel through the dashboard's own session, which carries the caller's identity and
  audit attribution with no new component.

The design in the ADRs keeps the new component read-only, reaches it only through the dashboard's service
proxy under Kubernetes RBAC, and leaves writes on the user's session. A cluster API is worth an ADR only
for a requirement that design cannot meet. **What would settle it:** a concrete requirement, such as a
durable cross-user record, that the proxy, RBAC and a read-only service cannot satisfy.

## Recovering from a lost response

A review is single-use and held in memory for five minutes in one page. If a create succeeds and the
response is lost, the user must not get a second serving, and must not be told it failed.

The proposed approach avoids a receipt store. The candidate already carries a deterministic name and a
digest, and a lost response is recovered in two steps.

1. **The refusal.** A successful create consumes its review, so sending the same review again fails at the
   lookup ("review expired or already submitted") and never reaches the create. The site treats that as
   "review again", which is the right instruction here too.
2. **The new review.** The new review's strict dry run is where `409 AlreadyExists` appears, because the
   object exists. Today that surfaces as a generic failure, so recovery needs a change to the review step:
   answer `AlreadyExists` by reading the object by name and comparing its digest. The same digest means an
   object with this content already exists, and the page reports it with its UID. A different digest is a
   conflict for the user.

The digest used for this comparison covers the manifest without per-attempt identifiers. The run identifier
the roadmap adds for attribution (`configiq.io/run-id`) is different on every review. If it were hashed, a
restarted page would build a new review with a new digest and would never recognise the object it had already
created, so it would report a conflict for the same deployment. Excluding it keeps the comparison about
content. It also means the run identifier cannot tell two authors apart by itself, which is the next point.

A same-digest match proves the content, not the author. Two users who create the same named recipe get the
same digest, so the second could be shown the first's object. Without a creation receipt the page must say
that an object with this content exists and that attribution could not be verified. It must not present the
object as this user's create, and must not link to it as verified.

What remains is replaying a five-minute review across replicas, which is a convenience, not a correctness
requirement.

**What would settle it:** a test of the decisive case, two users reviewing at once in one project, and a
demonstration that name determinism plus a digest comparison covers lost responses and restarts without
claiming another user's object.
[Qualification](qualification.md#recovery-and-concurrency) lists the cases.

## Attributing "Deployed with ConfigIQ"

The rendered object already carries `app.kubernetes.io/managed-by: configiq`. The roadmap's list needs a
plugin-specific origin and an opaque run identifier, and a way to confirm that an object is the one the
user created, because labels and annotations are editable. The open part is where a creation receipt
lives so the identity can be verified: only in the page, or somewhere durable.

**What would settle it:** the decision on [recovering from a lost response](#recovering-from-a-lost-response),
since both need to say what a creation leaves behind.

## Opening the native deployment page

The roadmap wanted a link from a created or listed serving to the console's own details page. A framed
page cannot move the console anywhere the console did not offer, and the protocol has no message for it.
The decision so far is to add none: the framed dialog keeps its receipt and its status refresh, and a
public page never mentions a create.

**What would settle it:** a console-side capability to open a named page, announced the way navigation
entries already are.

## Node shape in sizing

A cluster's nodes may not match the shape a catalog entry assumes: a node with one GPU against a system
entry that assumes eight per node, or usable memory a little below the nominal figure. A sizing request
carries no node shape today. Defaulting a page to "the GPU in this cluster" without making the shape an
explicit request fact would produce numbers that do not fit.

The shape should be an explicit input that the service resolves and reports back, in the way resolved
parallelism is, and a result for hardware with no measured basis should say so. **What would settle it:**
the decision on how sizing pages use the hardware facts ADR 1 leaves open.
