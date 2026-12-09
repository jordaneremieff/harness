import { createThreadsState, type ThreadsState } from "./thread-data.ts";

/** Threads and Efforts state per ordinary session; retained values contain no source handles. */
export interface DashboardState {
	exactTime: boolean;
	threads: ThreadsState;
}
export function createDashboardState(): DashboardState {
	return { exactTime: false, threads: createThreadsState() };
}
const sessions = new Map<string, DashboardState>();
export function dashboardSessionState(id: string): DashboardState {
	let state = sessions.get(id);
	if (!state) {
		state = createDashboardState();
		sessions.set(id, state);
	}
	return state;
}
