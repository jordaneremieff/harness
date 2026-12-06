import assert from "node:assert/strict";
import { it } from "node:test";
import { providerRetryRevision, sameRetryResult, olderProviderRetry } from "./await-retry-policy.ts";
import { interventionMatches, parseReportIntervention } from "./report-intervention.ts";
import type { ProducerRetry } from "./await-facts.ts";
const sessionId = "10000000-0000-4000-8000-000000000001";
const result = { sessionId, submissionId: 4, requestId: "work" };
it("shares semantic retry revisions and exact reference matching", () => {
	const retry: ProducerRetry = {
		state: "provider-retry",
		runId: 7,
		attempt: 2,
		nextRetryAt: 100,
		error: "provider claim",
		errorTruncated: false,
		results: [result],
	};
	assert.equal(sameRetryResult(result, { ...result, requestId: "other" }), false);
	assert.equal(sameRetryResult(result, { sessionId, submissionId: 4 }), true);
	assert.equal(providerRetryRevision(retry), providerRetryRevision({ ...retry, results: [] }));
	assert.notEqual(providerRetryRevision(retry), providerRetryRevision({ ...retry, attempt: 3 }));
	assert.equal(olderProviderRetry({ ...retry, attempt: 1 }, retry), true);
	assert.equal(olderProviderRetry(retry, retry), false);
	const intervention = parseReportIntervention({ producerRunId: 7, producerResults: [result] });
	assert.equal(interventionMatches(intervention, [result]), true);
	assert.equal(interventionMatches(intervention, [{ ...result, submissionId: 3 }]), false);
	assert.equal(interventionMatches(intervention, [{ ...result, requestId: "other" }]), false);
	assert.throws(() => parseReportIntervention({ ...intervention, producerResults: [result, result] }));
});
