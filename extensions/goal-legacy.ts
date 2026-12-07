import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Goal } from "./goal.ts";

/**
 * Reads the goal a session had under pi-goal-x 0.32 and earlier, where goals
 * lived in `.pi/goals/active_goal_*.md` shared by every session of a checkout
 * and the session only recorded which one it focused. Nothing is written back:
 * the files stay where they are for any session that still runs the old version.
 */

const FOCUS_ENTRY = "pi-goal-focus";
const STATE_ENTRY = "pi-goal-state";

interface LegacyRecord {
	id?: unknown;
	objective?: unknown;
	status?: unknown;
	createdAt?: unknown;
	updatedAt?: unknown;
	scheduler?: { owner?: unknown; monitorWait?: unknown };
}

interface CustomEntry {
	type: string;
	customType?: string;
	data?: unknown;
}

/** The file starts with the record as one JSON object; a "# Goal Prompt" section, if present, holds the latest objective. */
function parseGoalFile(content: string): LegacyRecord | null {
	let depth = 0, inString = false, escaped = false, end = -1;
	for (let i = 0; i < content.length && end < 0; i++) {
		const char = content[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === "\"") inString = false;
		} else if (char === "\"") inString = true;
		else if (char === "{") depth++;
		else if (char === "}" && --depth === 0) end = i;
	}
	if (end < 0) return null;
	let record: LegacyRecord;
	try { record = JSON.parse(content.slice(0, end + 1)); } catch { return null; }
	const body = content.slice(end + 1).split(/\r?\n/);
	const start = body.findIndex(line => line.trim() === "# Goal Prompt");
	if (start >= 0) {
		const stop = body.findIndex((line, i) => i > start && line.trim() === "## Progress");
		const objective = body.slice(start + 1, stop < 0 ? undefined : stop).join("\n").trim();
		if (objective) record.objective = objective;
	}
	return record;
}

function readGoalFiles(root: string): LegacyRecord[] {
	let names: string[];
	try { names = readdirSync(root); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return names
		.filter(name => /^active_goal_.*\.md$/.test(name) && lstatSync(path.join(root, name)).isFile())
		.map(name => parseGoalFile(readFileSync(path.join(root, name), "utf8")))
		.filter((record): record is LegacyRecord => record !== null);
}

/** Every unfinished old status (active, paused, blocked, budget_limited) continues as an active goal. */
function convert(record: LegacyRecord | null | undefined, sessionId: string): Goal | null {
	if (!record || typeof record.objective !== "string" || !record.objective.trim()) return null;
	if (record.status === "complete") return null;
	const owner = record.scheduler?.owner;
	if (typeof owner === "string" && owner !== sessionId) return null;
	return {
		id: typeof record.id === "string" ? record.id : `legacy-${sessionId}`,
		objective: record.objective.trim(),
		status: "active",
		waiting: record.status === "active" && !!record.scheduler?.monitorWait,
		createdAt: typeof record.createdAt === "string" ? record.createdAt : new Date().toISOString(),
	};
}

/**
 * The session's own goal: the one it focused, or, when focus was lost, the
 * one its scheduler claimed. Goals owned by another session are not taken.
 */
export function readLegacyGoal(cwd: string, sessionId: string, entries: readonly CustomEntry[]): Goal | null {
	const custom = (type: string) => entries.findLast(entry => entry.type === "custom" && entry.customType === type)?.data as Record<string, unknown> | undefined;
	const focus = custom(FOCUS_ENTRY);
	const state = custom(STATE_ENTRY);
	const root = typeof focus?.storageRoot === "string" ? focus.storageRoot : path.join(cwd, ".pi", "goals");
	const files = focus || state ? readGoalFiles(root) : [];
	const focusedId = typeof focus?.focusedGoalId === "string" ? focus.focusedGoalId : undefined;
	const claimed = files
		.filter(record => record.scheduler?.owner === sessionId)
		.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
	const candidates = [
		...files.filter(file => focusedId !== undefined && file.id === focusedId),
		...claimed,
		...(focus ? [] : [state?.goal as LegacyRecord | undefined]),
	];
	for (const candidate of candidates) {
		const goal = convert(candidate, sessionId);
		if (goal) return goal;
	}
	return null;
}
