# Pillars — Governance

Operating rules for the pillar corpus defined in [README.md](README.md). This file owns the operational application contract and consultation rules; subagent supply, falsification, composition paths, mutation rules, and provenance policy live in [GOVERNANCE-MAINTENANCE.md](GOVERNANCE-MAINTENANCE.md) (`resource:"governance-maintenance"`).

## Document Types

| Type | Purpose | Lifespan |
|---|---|---|
| `principle-*.md` | Core beliefs about systems, knowledge, and contribution | Evergreen |
| `pattern-*.md` | Structural procedures embodying principles | Evergreen |
| `heuristic-*.md` | Context-dependent recognition-to-move guidance | Evergreen |

Heuristics fire situationally when their recognition condition matches and is not defeated. No document type has automatic precedence over another.

## Application Contract

1. Match the current judgment moment to explicit recognition conditions.
2. A match creates a rebuttable obligation in the **decision procedure**: apply the guidance or identify the fact, binding constraint, inversion, sibling, carve-out, or contradiction that defeats it.
3. System and safety instructions, law, permissions, and explicit operator authority remain separate higher constraints.
4. Resolve apparent collisions by checking facts, source authority, recognition scope, and stated carve-outs—never by document type. If consequential guidance still conflicts, record a composition ambiguity and obtain the appropriate authority rather than inventing precedence.
5. Application may change a decision or stabilize an already-correct one. Citation, naming, retrieval, and doctrinal vocabulary do not prove application.
6. Routine work need not narrate doctrine. Name the governing pillar when the operator requests a Pillars evaluation, when a consequential distinction needs auditability, or when explaining a material override.
7. Consult the smallest relevant set. Full-corpus recital is not compliance.
8. Doctrine does not inherit across sessions, processes, subagents, or graders. See [GOVERNANCE-MAINTENANCE.md](GOVERNANCE-MAINTENANCE.md#supplying-doctrine-to-subagents) when delegating doctrine.
9. Reality can expose a doctrine defect. Use contradiction handling and operator-approved governance rather than forcing compliance.

## Consultation Procedure

1. Read [README.md](README.md) (`{}`) or inspect the inline excerpts returned by a draft check. Index rows quote each entry's `index` sentence; treat them as a shortlist, not complete recognition rules and never as proof that no pillar applies.
2. If your situation's vocabulary misses every index line, search entry bodies using the situation's nouns and verbs. Inspect plausible Recognition sections before concluding none apply.
3. Load the full body of each matching entry whose Statement/Core/Decision Heuristic (principles), Intent/Problem/Solution (patterns), or Recognition/Move (heuristics) governs the decision, unless an inline excerpt already supplies the needed operative rules.
4. Decide whether each match binds or is defeated under the application contract. State why a plausible sibling does not bind when the distinction matters.
5. Apply the result to the artifact or decision; narrate only under item 6 of the application contract.
6. Re-ground any forwarded excerpt through its canonical name and path before relying on it.
7. If reality contradicts the doctrine, classify the contradiction rather than forcing compliance.

## Contradiction Handling

When an implementation or decision appears to violate a pillar, classify the difference:

- **Acceptable:** *Escape hatch* (deliberate, bounded override), *Different concern* (dimension the pillar does not govern), or *Genuine ambiguity* (documented judgment trade-off).
- **Requires action:** *Bug* (fix implementation), *Design drift* (realign or record explicit divergence), *Missing pattern* (derive the structural rule), or *Doctrine defect* (revise the pillar through operator-approved mutation).

For falsification criteria, subagent supply, common composition paths, mutation rules, and provenance policy, read [GOVERNANCE-MAINTENANCE.md](GOVERNANCE-MAINTENANCE.md) (`resource:"governance-maintenance"`).
