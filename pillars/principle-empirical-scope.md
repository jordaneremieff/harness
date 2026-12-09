---
title: "Empirical Scope"
index: "Activity records are shaped by the arrangement that produced them. Use past observations to diagnose current friction and verify live effects, and let domain structure and intended outcomes govern design scope, priority and new capabilities."
---

# Principle: Empirical Scope

## Statement

Observations of usage, friction and survival are generated inside an existing arrangement of capabilities, costs and habits. They establish how work behaved under that arrangement and whether an enacted change produced its intended effect. They do not bound what a cleaner design or new capability makes possible, determine how much of a verified domain structure to support, or rank legacy workaround repairs ahead of removing the workaround itself.

## Core

Actors adapt to the tools and constraints in front of them. When a workflow requires destructive resets or manual coordination, people and agents avoid it and leave sparse traces. Meanwhile minor friction on a heavily used workaround produces large, repeatable counts, and recent incidents touch only the subset of a domain that past traffic happened to exercise.

When historical records inform a design, roadmap or evolution choice, separate two questions.

1. Ask what happened under the current arrangement. Past logs, error rates and audit counts show where existing paths fail or waste effort, and live telemetry shows what a shipped change did.
2. Ask what arrangement should replace it. Intended outcomes, target domain structure, causal mechanism and total system cost determine whether a capability removes a real bottleneck, whether a design covers the domain coherently, and which work comes first.

Positive counts on a legacy path establish that the path is busy today. They do not show that patching that path outranks replacing it or that unlogged cases of an already verified domain structure deserve partial shims. Where a capability addresses a verified structural constraint or workflow bottleneck, absence of prior usage records reflects the missing capability rather than missing value.

## Rationale

Improving a system solely where past logs cluster optimizes the current way of working instead of advancing beyond it. Fitting mechanisms tightly to logged incidents produces narrow patches around yesterday's sample, followed by further patches and routing exceptions as adjacent cases appear. Modeling the verified structure of the domain in one commitment usually requires less total machinery than climbing toward it through shims shaped around isolated incidents.

Treating retrospective counts as the primary warrant for commitment also creates a blind spot for foundational improvements. Capabilities that make an avoided workflow practical cannot accumulate usage shares before they exist. Giving target structure and workflow mechanics direct standing alongside incident history lets design remove root constraints instead of polishing workarounds.

## Manifestations

### Capability replacement versus busy path patching

A tool that agents use to run a multi-step job requires a destructive reset before each replay, so agents rarely replay the job and inspect code statically instead. A session audit records heavy counts for a malformed call parameter and only a small share for replay friction. Ordering the work by observed share polishes the busy path first and buries state checkpoints at the end. Judging by workflow structure places state checkpoints where their bottleneck removal belongs and folds the parameter fix into routine maintenance.

### Domain completeness versus incident shims

An infrastructure index fails to resolve variables in two repositories during an incident. Full inspection of the repository estate confirms hundreds of interpolation sites where configurations nest module calls several levels deep, even though recent sessions hit only shallow calls. Building a shallow shim satisfies the incident count and leaves the rest of the known graph broken by construction. Resolving module calls recursively matches the verified domain structure in one pass.

## Limits

Empirical observation remains decisive for factual claims about execution and outcome. Runtime telemetry, state inspection and reproduction runs establish what a system did and whether a shipped change worked. Structural reasoning never proves that untested code functions at runtime or overrides live evidence that contradicts a design premise.

Genuine behavioral and experiential unknowns still require live observation. When value depends on how a person experiences an interface, how a model responds to a prompt change, or how an external system behaves under load, structural analysis cannot settle that question alone. Use a coherent increment or bounded probe whose observation directly tests that open question.

Verified present structure differs from imagined future demand. Supporting cases that already exist in the domain the work serves grounds scope in current reality. Adding extension registries or compatibility hooks for hypothetical future consumers invents unverified requirements and remains speculative infrastructure.

Authority and consent limits stay intact. When an ambitious architectural change exceeds current delegation, deliver the complete unshrunk recommendation and its structural basis to the party who answers for that scope instead of trimming the proposal to match past counts.

## Relationship to Other Pillars

[Epistemological Grounding](principle-epistemological-grounding.md) and [Triangulated Truth](principle-triangulated-truth.md) establish which sources define or observe facts across facets. Empirical Scope governs how far verified records of past execution reach when shaping what a system becomes next.

[Metric Reification](heuristic-metric-reification.md) keeps descriptive statistics bound to their conditions and opportunity to act, and [Coverage Calibration](heuristic-coverage-calibration.md) bounds claims from partial search samples. [Proof Burden](heuristic-proof-burden.md) tests discretionary studies, pilots and asymmetric proof standards that delay a change. Empirical Scope governs the structural choice that remains when coverage is complete, statistics are accurate, and no study delays action, so positive counts on old workflows do not shrink verified domain models or outrank capabilities that transform the workflow.

[Compositional Simplicity](principle-compositional-simplicity.md) counts complexity across the whole system, and [Harness Over Architecture](heuristic-harness-over-architecture.md) selects the lowest sufficient layer while separating learning probes from continuing infrastructure. Empirical Scope supplies the prospective structural warrant both entries consume when verified domain structure or a concrete workflow bottleneck justifies direct commitment.

[Survival Selection](heuristic-survival-selection.md) treats persistence through transitions as evidence of a demonstrated job, bounded here where capabilities never existed or past friction suppressed the workflow. [Creative Emergence](principle-creative-emergence.md) develops new possibilities, [Experienced Increment](pattern-experienced-increment.md) tests experiential assumptions through coherent slices, and [Decision Ownership](principle-decision-ownership.md) places judgment and consent with their proper holders.
