import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// The extension imports pi's runtime packages, which this repository does not
// install; load them from the pi installation next to the running node binary.
const sdkRoot = process.env.PI_SDK_ROOT ?? join(dirname(process.execPath), "..", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
const sdkRequire = createRequire(join(sdkRoot, "package.json"));
const { createJiti } = sdkRequire("jiti");
const jiti = createJiti(import.meta.url, {
	// The same aliases pi's own extension loader uses for unbundled Node builds.
	alias: {
		"@earendil-works/pi-coding-agent": join(sdkRoot, "dist", "index.js"),
		"@earendil-works/pi-ai": join(sdkRoot, "node_modules", "@earendil-works", "pi-ai", "dist", "compat.js"),
		"@earendil-works/pi-tui": join(sdkRoot, "node_modules", "@earendil-works", "pi-tui", "dist", "index.js"),
		typebox: sdkRequire.resolve("typebox"),
	},
});
const { default: goalExtension, GOAL_WAIT_CONFIRM, GOAL_WAIT_NO_SOURCE } = await jiti.import("../extensions/goal.ts");

type Entry = { type: string; customType?: string; data?: unknown };
type Verdict = { approved: boolean; report: string; error?: string };

const reply = (text = "Working on it.") => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });

/** One pi session with the extension loaded. `entries` is the session's branch, shared across reloads and forks. */
function session(t: any, options: { id?: string; cwd?: string; entries?: Entry[]; verdict?: Verdict } = {}) {
	const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), "pi-goal-test-"));
	if (!options.cwd) t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const entries = options.entries ?? [];
	const handlers = new Map<string, (event: any, ctx: any) => unknown>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const sent: string[] = [];
	const notices: string[] = [];
	const monitor = { active: 0, sequence: 0 };
	let pending = false;
	let verdict: Verdict = options.verdict ?? { approved: true, report: "<approved/>" };
	const ctx = {
		cwd,
		sessionManager: { getSessionId: () => options.id ?? "session-1", getBranch: () => entries },
		ui: { notify: (text: string) => notices.push(text), setStatus() {} },
		hasPendingMessages: () => pending,
	};
	goalExtension({
		on: (name: string, handler: any) => handlers.set(name, handler),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerCommand: (name: string, command: any) => commands.set(name, command),
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data: structuredClone(data) }),
		sendMessage: (message: { customType: string; content: string }) => { if (message.customType === "pi-goal-event") sent.push(message.content); },
		events: { emit: (_name: string, query: object) => Object.assign(query, monitor) },
		getThinkingLevel: () => "high",
	}, { audit: async () => verdict });
	const emit = (name: string, event: object = {}) => handlers.get(name)?.(event, ctx);
	const h = {
		cwd, entries, sent, monitor,
		setPending(value: boolean) { pending = value; },
		setVerdict(value: Verdict) { verdict = value; },
		command: (name: string, args = "") => commands.get(name).handler(args, ctx),
		/** What /goal reports about the current goal. */
		async status(): Promise<string> {
			await h.command("goal");
			return notices.at(-1) ?? "";
		},
		/** The goal text the next model request carries, if any. */
		async requestGoal(): Promise<string | undefined> {
			const result = await emit("context", { messages: [{ role: "user", content: "hello" }] }) as { messages: any[] } | undefined;
			return result?.messages.find(message => message.customType === "pi-goal-context")?.content;
		},
		/** One agent run: the messages it consumes, then its final assistant message. */
		async run(incoming: object[], final: object = reply(), beforeSettle = () => {}) {
			await emit("agent_start");
			for (const message of incoming) await emit("message_start", { message });
			await emit("agent_end", { messages: [...incoming, final] });
			beforeSettle();
			await emit("agent_settled", { aborted: false });
		},
		user: (text: string, final?: object) => h.run([{ role: "user", content: text }], final),
		continuation: (final?: object, beforeSettle?: () => void) => h.run([{ role: "custom", customType: "pi-goal-event", content: "continue" }], final, beforeSettle),
		/** A background exec session reports; pi delivers its message as the next run. */
		notification(final?: object) {
			monitor.sequence++;
			return h.run([{ role: "custom", customType: "monitor-event", details: { sequence: monitor.sequence } }], final);
		},
		/** A background exec session reports while a run is in progress; pi steers its message into that run. */
		async steeredNotification(final?: object) {
			await emit("agent_start");
			monitor.sequence++;
			const message = { role: "custom", customType: "monitor-event", details: { sequence: monitor.sequence } };
			await emit("message_start", { message });
			await emit("agent_end", { messages: [message, final ?? reply()] });
			await emit("agent_settled", { aborted: false });
		},
		complete: (summary = "done") => tools.get("update_goal").execute("call-1", { status: "complete", completion_summary: summary }, undefined, undefined, ctx),
	};
	emit("session_start", { reason: "startup" });
	return h;
}

function writeLegacyGoal(cwd: string, record: Record<string, unknown>, objective = String(record.objective)): void {
	const dir = join(cwd, ".pi", "goals");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `active_goal_2026111703474769_${record.id}.md`), `${JSON.stringify({ version: 3, ...record }, null, 2)}\n\n# Goal Prompt\n\n${objective}\n\n## Progress\n\n- Status: ${record.status}\n`);
}

const focus = (focusedGoalId: string | null): Entry => ({ type: "custom", customType: "pi-goal-focus", data: { version: 1, focusedGoalId, reason: "selected" } });

test("after a user message, work on the goal continues without any resume step", async t => {
	const h = session(t);
	await h.command("goal", "Ship the CSV export");

	await h.user("Before that, rename the button to Download.");

	assert.equal(h.sent.length, 2);
	assert.match(await h.requestGoal() ?? "", /Ship the CSV export/);
});

test("an interrupted run stops continuing until the next message, which resumes the goal", async t => {
	const h = session(t);
	await h.command("goal", "Ship the CSV export");
	await h.run([], { role: "assistant", stopReason: "aborted", content: [] });
	assert.equal(h.sent.length, 1);

	await h.user("Go on.");

	assert.equal(h.sent.length, 2);
});

test("a session has one goal that other sessions and forks of the same checkout do not see", async t => {
	const first = session(t, { id: "session-1" });
	await first.command("goal", "First objective");
	await first.command("goal", "Second objective");

	const reloaded = session(t, { id: "session-1", cwd: first.cwd, entries: first.entries });
	const other = session(t, { id: "session-2", cwd: first.cwd });
	const fork = session(t, { id: "session-3", cwd: first.cwd, entries: structuredClone(first.entries) });

	const goal = await reloaded.requestGoal() ?? "";
	assert.match(goal, /Second objective/);
	assert.doesNotMatch(goal, /First objective/);
	assert.equal(await other.requestGoal(), undefined);
	assert.equal(await fork.requestGoal(), undefined);
});

test("an approved completion ends the goal; a rejected one keeps it going", async t => {
	const h = session(t, { verdict: { approved: false, report: "Tests are missing.\n<disapproved/>" } });
	await h.command("goal", "Ship the CSV export");

	const rejected = await h.complete();
	await h.continuation();
	assert.match(rejected.content[0].text, /Tests are missing/);
	assert.equal(h.sent.length, 2);

	h.setVerdict({ approved: true, report: "<approved/>" });
	await h.complete();
	await h.continuation();
	assert.equal(h.sent.length, 2);
	assert.equal(await h.requestGoal(), undefined);
});

test("a running background session lets a confirmed GOAL_WAIT stop continuation, also across a reload", async t => {
	const h = session(t);
	await h.command("goal", "Watch the deploy");
	h.monitor.active = 1;

	await h.continuation(reply("Waiting for the deploy. GOAL_WAIT"));
	assert.equal(h.sent.at(-1)?.includes(GOAL_WAIT_CONFIRM), true);
	await h.continuation(reply("Nothing else to do. GOAL_WAIT"));
	const sentBeforeReload = h.sent.length;
	assert.match(await h.status(), /waiting/);
	const reloaded = session(t, { cwd: h.cwd, entries: h.entries });
	await reloaded.run([]);

	assert.equal(h.sent.length, sentBeforeReload);
	assert.equal(reloaded.sent.length, 0);
});

test("GOAL_WAIT without a running background session continues with an explanation", async t => {
	const h = session(t);
	await h.command("goal", "Watch the deploy");

	await h.continuation(reply("GOAL_WAIT"));

	assert.equal(h.sent.at(-1)?.includes(GOAL_WAIT_NO_SOURCE), true);
});

test("a background notification or a user message ends the wait, and the extension adds no duplicate run", async t => {
	for (const wake of ["notification", "user"] as const) {
		const h = session(t);
		await h.command("goal", "Watch the deploy");
		h.monitor.active = 1;
		await h.continuation(reply("GOAL_WAIT"));
		await h.continuation(reply("GOAL_WAIT"));
		const sentWhileWaiting = h.sent.length;

		if (wake === "notification") await h.notification();
		else await h.user("Status?");

		assert.equal(h.sent.length, sentWhileWaiting + 1, wake);
	}
});

test("a wait needs a fresh confirmation after a user message", async t => {
	const h = session(t);
	await h.command("goal", "Watch the deploy");
	h.monitor.active = 1;
	await h.continuation(reply("GOAL_WAIT"));
	const sentBefore = h.sent.length;

	await h.user("Anything new?", reply("GOAL_WAIT"));

	assert.equal(h.sent.length, sentBefore + 1);
	assert.equal(h.sent.at(-1)?.includes(GOAL_WAIT_CONFIRM), true);
});

test("a notification that arrives after the final reply prevents the wait and brings its own run", async t => {
	const h = session(t);
	await h.command("goal", "Watch the deploy");
	h.monitor.active = 1;
	await h.continuation(reply("GOAL_WAIT"));
	const sentBefore = h.sent.length;

	await h.continuation(reply("GOAL_WAIT"), () => { h.monitor.sequence++; });

	assert.equal(h.sent.length, sentBefore);
	assert.doesNotMatch(await h.status(), /waiting/);
});

test("a notification taken in during a run does not keep the run from waiting", async t => {
	const h = session(t);
	await h.command("goal", "Watch the deploy");
	h.monitor.active = 1;
	await h.continuation(reply("GOAL_WAIT"));

	await h.steeredNotification(reply("Still running. GOAL_WAIT"));

	assert.match(await h.status(), /waiting/);
});

test("pending messages are left to start the next run", async t => {
	const h = session(t);
	await h.command("goal", "Watch the deploy");
	h.monitor.active = 1;
	await h.continuation(reply("GOAL_WAIT"));
	const sentBefore = h.sent.length;
	h.setPending(true);

	await h.continuation(reply("GOAL_WAIT"));

	assert.equal(h.sent.length, sentBefore);
	assert.doesNotMatch(await h.status(), /waiting/);
});

test("only the final assistant text requests GOAL_WAIT", async t => {
	const h = session(t);
	await h.command("goal", "Watch the deploy");
	h.monitor.active = 1;

	await h.user("GOAL_WAIT", reply("Checked the logs."));

	assert.equal(h.sent.at(-1), "Continue working toward this session's goal.");
});

test("a goal from an old .pi/goals file continues as active, whatever stop state it was saved in", async t => {
	for (const status of ["paused", "blocked", "budget_limited", "active"]) {
		const cwd = mkdtempSync(join(tmpdir(), "pi-goal-legacy-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		writeLegacyGoal(cwd, { id: "g1", objective: "stale copy", status, autoContinue: false, scheduler: { owner: "session-1", phase: "interrupted" } }, "Finish the migration");

		const h = session(t, { cwd, entries: [focus("g1")] });
		await h.user("Continue.");

		assert.match(await h.requestGoal() ?? "", /Finish the migration/, status);
		assert.equal(h.sent.length, 1, status);
	}
});

test("old goal files of other sessions or completed goals are not taken over", async t => {
	const h = session(t);
	writeLegacyGoal(h.cwd, { id: "theirs", objective: "Other work", status: "active", scheduler: { owner: "session-2" } });
	writeLegacyGoal(h.cwd, { id: "done", objective: "Finished work", status: "complete", scheduler: { owner: "session-1" } });

	for (const focused of ["theirs", "done", null]) {
		const reloaded = session(t, { cwd: h.cwd, entries: [focus(focused)] });
		assert.equal(await reloaded.requestGoal(), undefined, String(focused));
	}
});

test("a session that lost focus of its old goal finds it again", async t => {
	const h = session(t);
	writeLegacyGoal(h.cwd, { id: "mine", objective: "Orchestrate the issue", status: "paused", scheduler: { owner: "session-1" } });

	const reloaded = session(t, { cwd: h.cwd, entries: [focus("mine"), focus(null)] });

	assert.match(await reloaded.requestGoal() ?? "", /Orchestrate the issue/);
});

test("an old goal saved while waiting keeps waiting, and the imported goal no longer depends on the file", async t => {
	const h = session(t);
	writeLegacyGoal(h.cwd, { id: "g1", objective: "Watch the deploy", status: "active", scheduler: { owner: "session-1", phase: "waiting", monitorWait: { since: 1 } } });
	const entries = [focus("g1")];
	const imported = session(t, { cwd: h.cwd, entries });
	rmSync(join(h.cwd, ".pi"), { recursive: true });

	const reloaded = session(t, { cwd: h.cwd, entries });
	await reloaded.run([]);

	assert.equal(reloaded.sent.length, 0);
	assert.match(await reloaded.requestGoal() ?? "", /Watch the deploy/);
	assert.equal(imported.sent.length, 0);
});
