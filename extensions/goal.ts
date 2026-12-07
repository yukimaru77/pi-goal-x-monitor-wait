import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { runCompletionAudit, type CompletionAuditor } from "./goal-auditor.ts";
import { readLegacyGoal } from "./goal-legacy.ts";

/**
 * One goal per pi session. While it is active the agent keeps working on it:
 * every run that ends normally is followed by a continuation, until the goal
 * is completed (through the auditor) or cleared. User messages are always
 * taken as they are; nothing here tells the agent to stop working.
 */
export interface Goal {
	id: string;
	objective: string;
	status: "active" | "complete";
	/** GOAL_WAIT: no continuation until a user message or a background exec notification arrives. */
	waiting: boolean;
	createdAt: string;
}

/** Session entry holding the goal. `sessionId` keeps a forked session from inheriting it. */
export const GOAL_ENTRY = "pi-goal-session";
export const GOAL_EVENT = "pi-goal-event";
/** Display-only audit reports written by pi-goal-x 0.32 and earlier; kept out of the model context. */
const LEGACY_AUDIT_ENTRY = "pi-goal-audit-event";

const KICKOFF = "A new goal was set for this session. Start working on it now.";
const CONTINUE = "Continue working toward this session's goal.";
export const GOAL_WAIT_CONFIRM = "GOAL_WAIT is not entered yet. Before waiting, check once more: is there really no independent work, deepening or investigation that can advance now, independent of what you are waiting for? If there is, do it now. If there is none, end this turn with GOAL_WAIT again; that enters the wait.";
export const GOAL_WAIT_NO_SOURCE = "GOAL_WAIT was not entered because no exec_command session is running in the background (see exec_list). Continue useful goal work, or start the command whose result you need with exec_command before ending with GOAL_WAIT. Do not claim to be waiting without a wake source.";

function goalContext(goal: Goal): string {
	return [
		"<session_goal>",
		"The user set this goal for the session. Keep working toward it until it is achieved.",
		"",
		"<objective>",
		goal.objective,
		"</objective>",
		"",
		"- The user's messages always come first: act on what they say right away, even when it departs from the goal.",
		"- When every part of the objective is achieved and verified, call update_goal with status \"complete\" and a completion_summary. An independent auditor reviews the claim; if it rejects the claim, address its findings and keep working.",
		"- If nothing can advance the goal until a background exec_command session that is still running reports back, end your final reply with GOAL_WAIT. Its notification or a user message wakes you.",
		"</session_goal>",
	].join("\n");
}

function oneLine(text: string, max: number): string {
	const line = text.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max - 3)}...` : line;
}

function finalText(message: unknown): string | undefined {
	const last = message as { role?: string; stopReason?: string; content?: unknown } | undefined;
	if (last?.role !== "assistant" || last.stopReason !== "stop" || !Array.isArray(last.content)) return undefined;
	return last.content.filter(part => part?.type === "text").map(part => String(part.text ?? "")).join("");
}

export default function goalExtension(pi: ExtensionAPI, { audit = runCompletionAudit }: { audit?: CompletionAuditor } = {}): void {
	let goal: Goal | null = null;
	let inRun = false;
	/** Latest background-exec notification this run has seen; a newer one brings its own turn. */
	let runSequence = 0;
	/** How the run's last assistant message ended: normally, or asking for GOAL_WAIT. Undefined after an abort or error. */
	let runEnd: "stop" | "wait" | undefined;
	/** The previous run asked for GOAL_WAIT and was asked to confirm; asking again enters the wait. */
	let waitConfirmPending = false;

	function monitors(): { active: number; sequence: number } {
		const query = { active: 0, sequence: 0 };
		pi.events.emit("pi-monitor:query", query);
		return query;
	}
	function show(ctx: ExtensionContext): void {
		const state = goal?.waiting ? "waiting (GOAL_WAIT)" : "active";
		ctx.ui.setStatus("goal", goal?.status === "active" ? `goal: ${state} - ${oneLine(goal.objective, 60)}` : undefined);
	}
	function save(ctx: ExtensionContext): void {
		pi.appendEntry(GOAL_ENTRY, { sessionId: ctx.sessionManager.getSessionId(), goal });
		show(ctx);
	}
	function setWaiting(ctx: ExtensionContext, waiting: boolean): void {
		if (!goal || goal.waiting === waiting) return;
		goal = { ...goal, waiting };
		save(ctx);
	}
	function send(content: string): void {
		pi.sendMessage({ customType: GOAL_EVENT, content, display: false, details: { goalId: goal?.id } }, { triggerTurn: true, deliverAs: "followUp" });
	}
	function setGoal(objective: string, ctx: ExtensionContext): void {
		const replaced = goal?.status === "active";
		goal = { id: randomUUID(), objective, status: "active", waiting: false, createdAt: new Date().toISOString() };
		waitConfirmPending = false;
		save(ctx);
		ctx.ui.notify(`${replaced ? "Replaced the previous goal. " : ""}Goal set: ${oneLine(objective, 200)}`, "info");
		send(KICKOFF);
	}
	function restore(ctx: ExtensionContext): void {
		inRun = false;
		runEnd = undefined;
		waitConfirmPending = false;
		const sessionId = ctx.sessionManager.getSessionId();
		const entries = ctx.sessionManager.getBranch();
		const stored = entries.findLast(entry => entry.type === "custom" && entry.customType === GOAL_ENTRY);
		goal = null;
		if (stored?.type === "custom") {
			const data = stored.data as { sessionId?: string; goal?: Goal | null } | undefined;
			if (data?.sessionId === sessionId && data.goal) goal = { ...data.goal };
		} else {
			try {
				goal = readLegacyGoal(ctx.cwd, sessionId, entries);
			} catch (error) {
				ctx.ui.notify(`Could not read this session's goal from .pi/goals: ${error instanceof Error ? error.message : String(error)}`, "warning");
			}
			if (goal) save(ctx);
		}
		show(ctx);
	}

	pi.on("session_start", async (_event, ctx) => restore(ctx));
	pi.on("session_tree", async (_event, ctx) => restore(ctx));

	// The goal sits at the head of every request, so it survives compaction and keeps the cached prefix stable.
	pi.on("context", async event => {
		const messages = event.messages.filter(message => !(message.role === "custom" && message.customType === LEGACY_AUDIT_ENTRY));
		if (goal?.status === "active") {
			const head = messages.findIndex(message => message.role !== "system");
			messages.splice(head < 0 ? messages.length : head, 0, {
				role: "custom", customType: "pi-goal-context", content: goalContext(goal), display: false, timestamp: Date.parse(goal.createdAt) || 0,
			});
		}
		return messages.length === event.messages.length && goal?.status !== "active" ? undefined : { messages };
	});

	pi.on("agent_start", async () => {
		if (inRun) return; // retries and compaction can restart the agent within one run
		inRun = true;
		runEnd = undefined;
		runSequence = monitors().sequence;
	});
	pi.on("message_start", async (event, ctx) => {
		const message = event.message;
		if (message.role === "user") {
			waitConfirmPending = false; // new input needs a fresh confirmation
			setWaiting(ctx, false);
		} else if (message.role === "custom" && message.customType === "monitor-event") {
			const sequence = (message.details as { sequence?: unknown } | undefined)?.sequence;
			if (typeof sequence === "number") runSequence = Math.max(runSequence, sequence);
			setWaiting(ctx, false);
		}
	});
	pi.on("agent_end", async event => {
		const text = finalText(event.messages.at(-1));
		runEnd = text === undefined ? undefined : text.includes("GOAL_WAIT") ? "wait" : "stop";
	});
	pi.on("agent_settled", async (_event, ctx) => {
		inRun = false;
		const end = runEnd;
		runEnd = undefined;
		// After an abort or a provider error the goal stays active and the next message resumes it.
		if (goal?.status !== "active" || goal.waiting || !end) return;
		if (ctx.hasPendingMessages()) return; // that message starts the next run
		const background = monitors();
		if (background.sequence !== runSequence) return; // the notification brings its own turn
		if (end === "stop") {
			waitConfirmPending = false;
			send(CONTINUE);
		} else if (background.active === 0) {
			waitConfirmPending = false;
			send(`${CONTINUE}\n\n${GOAL_WAIT_NO_SOURCE}`);
		} else if (!waitConfirmPending) {
			waitConfirmPending = true;
			send(`${CONTINUE}\n\n${GOAL_WAIT_CONFIRM}`);
		} else {
			waitConfirmPending = false;
			setWaiting(ctx, true);
		}
	});

	pi.registerTool({
		name: "update_goal",
		label: "Complete goal",
		description: "Mark this session's goal complete once every part of its objective is achieved and verified. An independent read-only auditor checks the repository first; a rejected claim leaves the goal active.",
		parameters: Type.Object({
			status: Type.Literal("complete"),
			completion_summary: Type.Optional(Type.String({ description: "What was done and how it was verified. The auditor treats it as a claim, not as evidence." })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const audited = goal;
			if (audited?.status !== "active") {
				return { content: [{ type: "text", text: "This session has no active goal." }], details: { goal } };
			}
			const result = await audit({ ctx, objective: audited.objective, completionSummary: params.completion_summary, thinkingLevel: pi.getThinkingLevel(), signal });
			if (goal?.id !== audited.id) {
				return { content: [{ type: "text", text: "The goal was replaced or cleared during the audit; nothing was completed." }], details: { goal } };
			}
			if (!result.approved) {
				const reason = result.error ? `The audit did not reach a verdict: ${result.error}` : "The auditor rejected the completion claim.";
				return { content: [{ type: "text", text: `${reason} The goal stays active.\n\n${result.report}`.trim() }], details: { goal, audit: result } };
			}
			goal = { ...goal, status: "complete", waiting: false };
			save(ctx);
			return { content: [{ type: "text", text: `Goal complete. The auditor approved.\n\n${result.report}` }], details: { goal, audit: result } };
		},
	});

	const setGoalCommand = {
		description: "Set this session's goal and start working on it. Without an objective, show the current goal.",
		handler: async (args: string, ctx: ExtensionContext) => {
			const objective = args.trim();
			if (objective) { setGoal(objective, ctx); return; }
			if (!goal) ctx.ui.notify("This session has no goal. Use /goal <objective> to set one.", "info");
			else ctx.ui.notify(`Goal (${goal.status === "complete" ? "complete" : goal.waiting ? "waiting for GOAL_WAIT" : "active"}):\n${goal.objective}`, "info");
		},
	};
	pi.registerCommand("goal", setGoalCommand);
	// Kept for launchers that start a goal with /goal-direct.
	pi.registerCommand("goal-direct", setGoalCommand);
	pi.registerCommand("goal-clear", {
		description: "Remove this session's goal. The agent stops continuing it.",
		handler: async (_args, ctx) => {
			if (!goal) { ctx.ui.notify("This session has no goal.", "info"); return; }
			goal = null;
			waitConfirmPending = false;
			save(ctx);
			ctx.ui.notify("Goal cleared.", "info");
		},
	});
}
