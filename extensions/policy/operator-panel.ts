/** Attached-terminal route to the selected agent’s read-only Policy panel. */
import type { JsonValue, OperatorPanelModule, PanelHost } from "./frame.ts";
import { createPolicyViewState, type PolicyOperations, type PolicyViewState, policyView } from "./operator-view.ts";
import {
	deserializeFireSummary,
	deserializeSnapshot,
	type PolicyPanelAnswer,
	type PolicyPanelRequest,
	readPanelAnswer,
} from "./panel-protocol.ts";

const unexpected = () => new Error("The host answered a different policy request");

function routedOperations(host: PanelHost): PolicyOperations {
	const ask = async (request: PolicyPanelRequest, signal?: AbortSignal): Promise<PolicyPanelAnswer> =>
		readPanelAnswer(request, (await host.request(request as JsonValue, signal)).data);
	return {
		load: async (signal) => {
			const answer = await ask({ op: "load" }, signal);
			if (answer.op !== "load") throw unexpected();
			return {
				snapshot: deserializeSnapshot(answer.snapshot),
				fireSummary: deserializeFireSummary(answer.fireSummary),
				activity: answer.activity,
				scope: answer.scope,
			};
		},
		refresh: async () => {
			const answer = await ask({ op: "refresh" });
			if (answer.op !== "refresh") throw unexpected();
			return deserializeSnapshot(answer.snapshot);
		},
		inspect: async (view, id) => {
			const answer = await ask({ op: "inspect", view, ...(id === undefined ? {} : { id }) });
			if (answer.op !== "inspect") throw unexpected();
			return { text: answer.text, snapshot: deserializeSnapshot(answer.snapshot) };
		},
		data: async (args) => {
			const answer = await ask({ op: "data", args });
			if (answer.op !== "data") throw unexpected();
			return { outcome: answer.outcome, snapshot: deserializeSnapshot(answer.snapshot) };
		},
	};
}

/** Browsing position per attached target, kept while this terminal runs. */
const states = new Map<string, PolicyViewState>();

function stateFor(target: string): PolicyViewState {
	let state = states.get(target);
	if (!state) {
		state = createPolicyViewState();
		states.set(target, state);
	}
	return state;
}

export function operatorPanel(): OperatorPanelModule {
	return {
		version: 2,
		title: "Policy",
		open: (host) => policyView(host, routedOperations(host), stateFor(host.target.id)),
	};
}
