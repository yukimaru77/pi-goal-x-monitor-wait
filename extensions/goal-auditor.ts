import {
	createAgentSession,
	createExtensionRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionContext,
	type ResourceLoader,
} from "@earendil-works/pi-coding-agent";

export interface AuditRequest {
	ctx: ExtensionContext;
	objective: string;
	/** The executor's own claim. It is shown to the auditor as untrusted. */
	completionSummary?: string;
	thinkingLevel?: string;
	signal?: AbortSignal;
}

/** `approved` is true only when the report ends with the approval marker. `error` means no verdict was reached. */
export interface AuditResult {
	approved: boolean;
	report: string;
	error?: string;
}

export type CompletionAuditor = (request: AuditRequest) => Promise<AuditResult>;

/** Keeps payloads from closing the XML-ish blocks they are placed in. */
function escape(value: string): string {
	return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function auditPrompt(objective: string, completionSummary: string | undefined): string {
	return [
		"You are the independent completion auditor. Decide whether the user's objective is actually satisfied.",
		"1. Extract every explicit requirement of the objective. A requirement that is missing, contradicted, weakly verified or uninspectable means disapproval.",
		"2. Inspect the real artifacts with read, grep, find, ls and bash. Never modify files. Paperwork, counts and a passing build alone are not proof.",
		"3. Explain missing or weak evidence concisely.",
		"4. End with exactly <approved/> on the last line only if the objective is truly complete; otherwise end with exactly <disapproved/>.",
		"",
		"<objective>",
		escape(objective),
		"</objective>",
		"",
		"The executor's completion claim is a claim, never evidence:",
		"<executor_claim>",
		escape(completionSummary?.trim() || "(no claim provided)"),
		"</executor_claim>",
	].join("\n");
}

/** The auditor sees only the repository, not the executor's extensions, skills or context files. */
function isolatedResources(): ResourceLoader {
	return {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => "You are a read-only completion auditor. Never modify files. Never approve unless the user's objective is complete.",
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

/** Runs a read-only pi session on the executor's model. */
export const runCompletionAudit: CompletionAuditor = async ({ ctx, objective, completionSummary, thinkingLevel, signal }) => {
	const output: string[] = [];
	try {
		// The model registry wraps the live runtime, which carries the auth of extension providers.
		const modelRuntime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
		const { session } = await createAgentSession({
			cwd: ctx.cwd,
			model: ctx.model,
			thinkingLevel,
			modelRegistry: ctx.modelRegistry,
			...(modelRuntime ? { modelRuntime } : {}),
			resourceLoader: isolatedResources(),
			sessionManager: SessionManager.inMemory(ctx.cwd),
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false } }),
			tools: ["read", "grep", "find", "ls", "bash"],
		} as Parameters<typeof createAgentSession>[0]);
		const unsubscribe = session.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			for (const part of event.message.content) if (part.type === "text") output.push(part.text);
		});
		const abort = () => { void session.abort(); };
		signal?.addEventListener("abort", abort, { once: true });
		try {
			await session.prompt(auditPrompt(objective, completionSummary));
		} finally {
			signal?.removeEventListener("abort", abort);
			unsubscribe();
			session.dispose?.();
		}
	} catch (error) {
		return { approved: false, report: output.join("\n\n").trim(), error: error instanceof Error ? error.message : String(error) };
	}
	const report = output.join("\n\n").trim();
	if (signal?.aborted) return { approved: false, report, error: "The audit was aborted." };
	const lines = report.split("\n").map(line => line.trim()).filter(Boolean);
	const verdict = lines.at(-1);
	if (verdict === "<approved/>") return { approved: true, report };
	if (verdict === "<disapproved/>") return { approved: false, report };
	return { approved: false, report, error: "The auditor ended without a verdict." };
};
