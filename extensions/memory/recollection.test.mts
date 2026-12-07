import assert from "node:assert/strict";
import { test } from "node:test";
import type { Account, Episode } from "./episode.ts";
import { recollect } from "./recollection.ts";

function episode(subject: string, n: number, observation: string, overrides: Partial<Episode> = {}): Episode {
	return {
		id: `${subject}#2924437c-ed19-45af-b544-${String(n).padStart(12, "0")}`,
		subject,
		kind: "saw",
		observation,
		context: "During a bench check.",
		source: `record:sheet-${n}`,
		contributor: `observer-${n}`,
		recorded: "2026-08-17T10:05:00Z",
		...overrides,
	};
}

test("distinct observations furnish a two-hop path beyond the scene's language", () => {
	const glaze = episode("finish", 1, "The Kestrel-58 glaze stops transmission at 405 nm.", {
		context: "Flat sheet, after the second firing.",
		check: "Use a fresh sample from the same firing.",
	});
	const reader = episode("counter", 2, "The intake sensor emits 405nm. The backup uses the Sable-42 head.", {
		context: "Original emitter, high-gain position.",
	});
	const head = episode("spares", 3, "The Sable-42 head admits a reflected signal via its secondary channel.", {
		context: "With the opaque baffle in place.",
	});
	const wrongBand = episode("coatings", 4, "The Kestrel-75 finish scatters at 405 µm.");
	const display = episode("layout", 5, "The layout shows a glaze panel and a manual count above it.");
	const sources = [wrongBand, display, head, reader, glaze];
	const query = { scene: "Trial the Kestrel-58 glaze, then compare with a manual count." };
	const result = recollect(sources, query);
	assert.deepEqual(result, recollect([...sources].reverse(), query));
	assert.deepEqual(
		result.evidence.map(({ id }) => id),
		[glaze.id, reader.id, head.id, display.id],
	);
	assert.deepEqual(result.evidence[1].path[1], {
		kind: "association",
		from: glaze.id,
		to: reader.id,
		clues: [
			{
				kind: "measurement",
				from: { field: "observation", text: "405 nm" },
				to: { field: "observation", text: "405nm" },
			},
		],
		sourceRelationship: "different-locators",
	});
	assert.deepEqual(
		result.evidence[2].path.map(({ to }) => to),
		[glaze.id, reader.id, head.id],
	);
	assert.equal(result.evidence[0].check, glaze.check);
	assert.equal(result.evidence[0].observation, glaze.observation);
	assert.equal(result.evidence[0].context, glaze.context);
	assert.equal(result.evidence[0].source, glaze.source);
	assert.equal(result.evidence[0].contributor, glaze.contributor);
	assert.equal(result.evidence[0].recorded, glaze.recorded);
});

test("a named numeric code bridges observations without joining bare numbers, years or units", () => {
	const glaze = episode("finish", 1, "The Kestrel-58 sheet used violet indicator 7325.");
	const reader = episode("counter", 2, "Indicator 7325 had no contrast under the dim lamp.");
	const bare = episode("tally", 3, "7325 was the total after the second batch.");
	const otherCode = episode("packing", 4, "Carton 7325 was sent by rail.");
	const query = { scene: "Check the Kestrel-58 sheet." };
	const result = recollect([glaze, reader, bare, otherCode], query);
	assert.deepEqual(
		result.evidence.map(({ id }) => id),
		[glaze.id, reader.id],
	);
	assert.deepEqual(result.evidence[1].path[1], {
		kind: "association",
		from: glaze.id,
		to: reader.id,
		clues: [
			{
				kind: "identifier",
				from: { field: "observation", text: "indicator 7325" },
				to: { field: "observation", text: "Indicator 7325" },
			},
		],
		sourceRelationship: "different-locators",
	});
	assert.deepEqual(recollect([bare, otherCode], { scene: "7325" }).evidence, []);

	for (const [first, second] of [
		["winter 2024", "Winter 2024"],
		["year 7325", "Year 7325"],
		["clearance 45 mm", "Clearance 45 cm"],
		["clearance 45 mm", "Clearance 4.5 cm"],
	]) {
		const a = { ...glaze, observation: `The Kestrel-58 sheet had ${first}.` };
		const b = { ...reader, observation: `${second} had no recorded effect.` };
		assert.deepEqual(
			recollect([a, b], query).evidence.map(({ id }) => id),
			[a.id],
			`${first} versus ${second}`,
		);
	}
});

test("a shared ordinary word pair, a unit mismatch, and an unrelated scene do not supply evidence", () => {
	const aviation = episode("hydraulics", 1, "A crane shifted while the spring held 12 bar.");
	const wildlife = episode("nesting", 2, "A crane folded its elongated left wing beside the reed bed.");
	const sources = [aviation, wildlife];
	assert.deepEqual(recollect(sources, { scene: "Did the crane move above the bed?" }).evidence, []);
	assert.deepEqual(recollect(sources, { scene: "Inspect at 12 psi." }).evidence, []);
	assert.deepEqual(recollect(sources, { scene: "The calendar needs an extra weekend slot." }).evidence, []);
	assert.deepEqual(
		recollect(sources, { anchor: aviation.id }).evidence.map(({ id }) => id),
		[aviation.id],
	);
});

test("scoped amendments are visible from either side, including further amendments", () => {
	const baseline = episode("lock", 1, "The Myrtle-12 release opened at the low cut-out.", {
		context: "Hand mode in the sheltered bay and on the exposed pad.",
	});
	const correction = episode("shelter", 2, "The enclosed bay used the upper setting.", {
		context: "With the blue guard closed. The outdoor pad was not retested.",
		links: [{ kind: "replaces", target: baseline.id, reason: "Supersedes only the enclosed-bay observation." }],
	});
	const withdrawal = episode("selector", 3, "The notch was not a setting mark.", {
		context: "Only the finding about the enclosed bay is retracted.",
		links: [{ kind: "withdraws", target: correction.id, reason: "The wrong indicator was read." }],
	});
	const contrary = episode("outdoors", 4, "The lever resisted the usual pull.", {
		context: "In hand mode after sleet.",
		links: [
			{
				kind: "contradicts",
				target: baseline.id,
				reason: "The external setup behaved differently after precipitation.",
			},
		],
	});
	const unrelated = episode("spares", 5, "The low cut-out from the donor was reinstalled.");
	const sources = [baseline, correction, contrary, withdrawal, unrelated];
	const anchored = recollect(sources, { scene: "Check Myrtle-12 before release." });
	assert.deepEqual(
		anchored.evidence.map(({ id }) => id),
		[baseline.id],
	);
	assert.deepEqual(
		anchored.related.map(({ id }) => id),
		[correction.id, contrary.id, withdrawal.id],
	);
	assert.equal(anchored.evidence[0].use, "historical-for-linked-scope");
	assert.match(anchored.evidence[0].context, /exposed pad/);
	assert.deepEqual(anchored.evidence[0].qualifications[0], {
		from: correction.id,
		to: baseline.id,
		kind: "replaces",
		reason: "Supersedes only the enclosed-bay observation.",
		sourceRelationship: "different-locators",
	});
	assert.equal(anchored.related[0].use, "historical-for-linked-scope");
	assert.match(anchored.related[0].context, /not retested/);
	assert.deepEqual(
		anchored.related[0].qualifications.map(({ kind }) => kind),
		["withdraws", "replaces"],
	);
	const reverse = recollect(sources, { anchor: withdrawal.id });
	assert.equal(reverse.evidence[0].qualifications[0].to, correction.id);
	assert.equal(reverse.related.find(({ id }) => id === baseline.id)?.use, "historical-for-linked-scope");
	assert.equal(recollect([baseline], { anchor: baseline.id }).evidence[0].use, "episode");
});

test("the evidence distinguishes account prose and suppresses exact same-source copies", () => {
	const first = episode("cuts", 1, "The Rook-14 sample splintered beside both clamps.");
	const copy = episode("scraps", 2, first.observation, { source: first.source, recorded: "2030-01-01T00:00:00Z" });
	const different = episode("binding", 3, "The offcut slid out of the Rook-14 clamp.", {
		source: first.source,
		links: [{ kind: "narrows", target: first.id, reason: "The outer shoe did not engage." }],
	});
	const digest = "f".repeat(64);
	const account: Account = {
		id: `older-notes@${digest}`,
		digest,
		subject: "older-notes",
		kind: "account",
		source: "folder:compilation",
		context: "Compiled from handwritten pages.",
		observation: "Rook-14 often produced clean crosscuts.",
	};
	const sources = [copy, different, first, account, first];
	const result = recollect(sources, { scene: "Fit the Rook-14 clamp." });
	assert.equal(result.coverage.sameSourceCopiesCollapsed, 1);
	assert.equal(result.coverage.duplicateIds, 1);
	assert.equal(result.coverage.earlierAccountsExamined, 1);
	assert.deepEqual(new Set(result.evidence.map(({ id }) => id)), new Set([first.id, different.id, account.id]));
	assert.equal(result.evidence.find(({ id }) => id === first.id)?.qualifications[0].sourceRelationship, "same-locator");
	const anchoredAccount = recollect(sources, { anchor: account.id });
	assert.deepEqual(anchoredAccount.anchor, { id: account.id, kind: "source" });
	assert.equal(anchoredAccount.evidence[0].use, "earlier-account");
	assert.equal(anchoredAccount.evidence[0].digest, digest);
	assert.equal(anchoredAccount.evidence[0].contributor, undefined);
	assert.equal(anchoredAccount.evidence[0].recorded, undefined);
	assert.equal(recollect(sources, { anchor: copy.id }).evidence[0].id, copy.id);
	assert.deepEqual(recollect(sources, { anchor: "cuts" }).anchor, { id: "cuts", kind: "subject" });
});

test("an incoming confirmation preserves direction, reason and cited source", () => {
	const existing = episode("forms", 1, "The 42nd tray did not retain its shape.", {
		source: "https://records.example/trays#shape",
	});
	const proposed = episode("moulds", 2, "The corrugated liner redistributed pressure.", {
		links: [
			{
				kind: "confirms",
				target: existing.id,
				reason: "A second run reproduced the deformation with the same material.",
			},
		],
	});
	const result = recollect([existing, proposed], { scene: "Reopen https://records.example/trays#shape." });
	assert.equal(result.evidence[0].id, existing.id);
	const path = result.evidence[1].path;
	const step = path[1];
	assert.equal(step.kind, "recorded-link");
	assert.equal(step.from, existing.id);
	assert.equal(step.to, proposed.id);
	assert.equal(step.link.from, proposed.id);
	assert.equal(step.link.to, existing.id);
	assert.match(step.link.reason, /same material/);
});

test("a recorded contrast exposes both scopes without invalidating either one", () => {
	const dry = episode("sleeve", 1, "The sleeve fed straight.", { context: "Dry paper from the rack." });
	const wet = episode("transfer", 2, "The guide resisted the first pass.", {
		context: "Condensation on the sheet.",
		links: [{ kind: "contrast", target: dry.id, reason: "Wet and dry samples came from distinct checks." }],
	});
	for (const [record, other] of [
		[dry, wet],
		[wet, dry],
	]) {
		const result = recollect([dry, wet], { anchor: record.id });
		assert.equal(result.evidence[0].use, "episode");
		assert.equal(result.evidence[0].qualifications[0].kind, "contrast");
		assert.equal(result.evidence[0].qualifications[0].from, wet.id);
		assert.deepEqual(
			result.related.map(({ id, context, use }) => ({ id, context, use })),
			[{ id: other.id, context: other.context, use: "episode" }],
		);
	}
});

test("an exact citation label resolves records without borrowing subject or record identity", () => {
	const digest = "f".repeat(64);
	const account: Account = {
		id: `earlier-check@${digest}`,
		subject: "earlier-check",
		kind: "account",
		digest,
		source: `${"Additional archival provenance. ".repeat(25)} Survey card (FG-37), row 8.`,
		context: "One time only.",
		observation: "A light mark crossed the inner seal at 430 nm.",
	};
	const citation = episode("seal", 1, "A light mark crossed the seal.", { source: "Survey card: FG-37." });
	const rival = episode("label", 2, "FG-37 was printed on the card.", {
		context: "FG-37.",
		source: "Survey card FG-370.",
	});
	const other = episode("lamp", 3, "Its lamp emitted at 430 nm.", { source: "Survey card: FG-37-extra." });
	const correction = episode("proof", 4, "The outer strip used a different offset.", {
		links: [{ kind: "narrows", target: citation.id, reason: "The first reading did not cover the outer strip." }],
	});
	const result = recollect([other, account, correction, rival, citation], { anchor: "FG-37" });
	assert.deepEqual(result.anchor, { id: "FG-37", kind: "citation" });
	assert.deepEqual(
		result.evidence.map(({ id }) => id),
		[account.id, citation.id],
	);
	assert.deepEqual(result.evidence[0].path, [{ kind: "citation", to: account.id, label: "FG-37" }]);
	assert.match(result.evidence[0].source, /Survey card \(FG-37\), row 8\./);
	assert.equal(result.evidence[1].qualifications[0].from, correction.id);
	assert.deepEqual(
		result.related.map(({ id }) => id),
		[correction.id],
	);
	for (const anchor of ["fg-37", "card", "Survey card: FG-37.", "430"])
		assert.deepEqual(recollect([account, citation, rival], { anchor }).anchor, { id: anchor, kind: "not-found" });
	const direct = episode("fg-37", 5, "This subject is independent.");
	const lowercase = { ...citation, source: "Citation fg-37." };
	assert.deepEqual(recollect([direct, lowercase], { anchor: "fg-37" }).anchor, { id: "fg-37", kind: "subject" });
	for (const anchor of [account.id, citation.id]) {
		assert.deepEqual(recollect([rival, { ...other, source: `This index cites ${anchor}.` }], { anchor }).anchor, {
			id: anchor,
			kind: "not-found",
		});
		assert.deepEqual(recollect([account, citation], { anchor }).anchor, { id: anchor, kind: "source" });
	}
});

test("source, candidate, excerpt, link and byte omissions remain visible", () => {
	const ones = Array.from({ length: 1028 }, (_, i) => episode("counters", i + 1, "Sample stored."));
	const exact = ones.at(-1);
	assert.ok(exact);
	const truncated = recollect(ones, { anchor: exact.id }, false);
	assert.equal(truncated.evidence[0].id, exact.id);
	assert.equal(truncated.coverage.sourcesOmitted, 4);
	assert.equal(truncated.coverage.complete, false);
	assert.deepEqual(truncated, recollect([...ones].reverse(), { anchor: exact.id }, false));

	const original = episode("counters", 1, "The original.");
	const largeExcerpt = "🧪\u0000".repeat(450);
	const corrections = Array.from({ length: 20 }, (_, i) =>
		episode("counters", i + 2, largeExcerpt, {
			context: largeExcerpt,
			check: largeExcerpt,
			links: [{ kind: "contradicts", target: original.id, reason: largeExcerpt }],
		}),
	);
	const many = recollect([original, ...corrections], { anchor: "counters" });
	assert.equal(many.evidence[0].omittedQualifications, corrections.length - many.limits.qualificationsPerSource);
	assert.equal(many.coverage.evidenceOmitted > 0, true);
	assert.equal(many.coverage.complete, false);
	assert.equal(many.evidence[1].excerptClipped, true);
	assert.ok(Buffer.byteLength(JSON.stringify(many)) <= many.limits.resultBytes);

	const dangling = episode("gaps", 23, "Replay did not reproduce the mark.", {
		links: [{ kind: "narrows", target: original.id, reason: "The earlier record was unavailable." }],
	});
	assert.equal(recollect([dangling], { anchor: dangling.id }).coverage.unavailableLinkTargets, 1);
});

test("blank or oversized queries are rejected; missing anchors do not imply a corpus-wide absence", () => {
	for (const query of [{}, { scene: " " }, { scene: "a".repeat(2401) }, { anchor: " " }, { anchor: "x".repeat(193) }]) {
		assert.throws(() => recollect([], query), RangeError);
	}
	const result = recollect([], { anchor: "missing", scene: "Search here too." }, false);
	assert.deepEqual(result.anchor, { kind: "not-found", id: "missing" });
	assert.deepEqual(result.evidence, []);
	assert.match(result.message ?? "", /sources examined/);
	assert.equal(result.coverage.complete, false);
});
