# Pillars access

`pillars` reads current corpus sources and checks agent-authored drafts.
`pillars_usage` reads retained source-access counts from an append-only JSONL
log (`access.jsonl`). `/pillars` provides an operator reader and judgment tasks.
[Corpus governance](../../pillars/GOVERNANCE.md) owns the operational
application contract and consultation procedure;
[Governance maintenance](../../pillars/GOVERNANCE-MAINTENANCE.md)
(`resource:"governance-maintenance"`) owns subagent supply, falsification,
composition paths, mutation rules, and provenance policy.

## Check work, derive candidates, or review guidance

| Command | Task |
| --- | --- |
| `/pillars check [hint]` | Assess alignment, apply warranted corrections to the reasoning and artifacts, then continue authorised work in the same turn. |
| `/pillars derive [hint]` | Propose transferable guidance, an amendment, or no candidate. |
| `/pillars review [hint]` | Check clarity, scope, overlap, or observed mismatches. |

## Read the corpus

Consult while a judgment can still change, then apply matching entries (or name
the defeating fact, constraint, or contradiction). Routine execution of a
settled step needs no consultation.

```json
{}
{"resource":"governance"}
{"resource":"governance-maintenance"}
{"resource":"heuristic-verification-reach"}
```

Use an inventory identifier, not a path or `.md` filename. Only a default read
(`{}` or `{draft}`) can return an unchanged-inventory receipt when active model
context already holds the matching complete inventory.

| Operator command | Result |
| --- | --- |
| `/pillars` | Guide and inventory. Opens the read-only source panel in a terminal. |
| `/pillars browse` | Read-only source panel in a terminal; Markdown inventory otherwise. |
| `/pillars help` | Guide without a corpus read. |
| `/pillars read <resource> [<nextOffset> <referenceBodyDigest>]` | One bounded source page. |
| `/pillars usage [--days N]` | Access counts overview over the last N UTC days (1–30). |
| `/pillars revisions [--days N]` | Per-day access counts by resource, model, reasoning, stage, and digest. |

## Assess an agent-authored draft

Call `pillars({draft: "<concrete proposal>"})` alone before a consequential
decision, action, or answer. A fresh reading on the caller's model identifies
frame problems and up to six corpus leads; the extension extracts the operative
sections of up to three matched entries (with canonical IDs and SHA-256 digests)
inline inside the assessment task so the caller can apply them immediately
without extra governance or inventory round-trips. Token and cost usage for the
reading are recorded on `details.reading.usage` (and native `usage` without
double-charging).

## Access counts (`pillars_usage`)

When `pillars.collect` is enabled, `read` and `pillars` calls touching corpus
sources append one JSON line to `<dir>/access.jsonl` using atomic `O_APPEND`
writes (leaving any legacy files untouched). `pillars_usage` reads
`access.jsonl` directly for `overview` or `revisions` views across 1–30 UTC
days. Counts reflect source reads only, not doctrine application.

## Durable agents

The Durable contribution registers `pillars` and deferred `pillars_usage` with
`replay: "safe"`, emits the compact `pillars` prompt section without a mandatory
governance reread line, supplies the `/pillars` command, and serves the
read-only Agent app **Pillars** drawer tab (`agent-view.ts`).

## Configuration

[Settings](settings.ts) use the [configuration contract](../../docs/conventions/extension-config.md).
Environment wins over the `pillars` section of `<agentDir>/harness.json`, then
the default.

<!-- harness:settings:start -->
| Key | Environment | Type | Default | Applies | Constraints | Description |
|---|---|---|---|---|---|---|
| dir | `PI_PILLARS_DIR` | path | &lt;agentDir&gt;/pillars | reload | absolute input | Private aggregate directory. |
| corpus | `PI_PILLARS_CORPUS` | path | Package sibling ../../pillars | reload | absolute input | Corpus root with inventory and governance sources. |
| collect | `PI_PILLARS_COLLECT` | boolean | true | reload | none | Collect source access evidence. false stops collection only; corpus access and retained-data readback stay available. |
<!-- harness:settings:end -->

## Verification

```bash
node --test extensions/pillars/*.test.mts
node scripts/extension-load-check.mts extensions/pillars/index.ts
```
