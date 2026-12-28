/**
 * Complexity router for Claude in Pi (`claude-router/claude-auto`), on Pi's `anthropic` provider.
 *
 * - quick    -> claude-sonnet-5-6 low
 * - standard -> claude-sonnet-5-6 medium
 * - complex  -> claude-opus-5-6 high (xhigh / max when selected)
 * - direct (compaction and requests outside the agent loop) -> claude-sonnet-5-6 low, not classified
 *
 * Classifier: claude-haiku-5-5 without thinking, on the same provider.
 *
 * Prompt caches are not shared between models, so while Opus's cache is warm the router stays on Opus and only changes
 * the effort. Pi sends that as a per-message effort, which keeps the cached prefix.
 */

import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Api, Context, Message, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

export const ROUTER_PROVIDER = "claude-router";
export const ROUTER_MODEL_ID = "claude-auto";
export const ANTHROPIC_PROVIDER = "anthropic";
export const SONNET = "claude-sonnet-5-6";
export const OPUS = "claude-opus-5-6";
export const HAIKU = "claude-haiku-5-5";

/** Anthropic's default cache lifetime is 5 minutes; ten seconds of margin. */
export const CACHE_IDLE_TTL_MS = 290_000;
const CLASSIFY_TIMEOUT_MS = 4_000;

const DEFAULT_TELEMETRY_PATH = join(homedir(), ".pi", "agent", "logs", "claude-router-telemetry.jsonl");
const RESET_ENTRY_TYPE = "claude-router-reset";
const EDIT_TOOLS = new Set(["edit", "write"]);

export const TIERS = ["quick", "standard", "complex"] as const;
export type Tier = (typeof TIERS)[number];
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export interface Classification {
	tier: Tier;
	classifyMs: number;
	fallback: boolean;
	fallbackReason?: string;
}

export interface RouterState {
	phase: "planning" | "implementation";
	tier: Tier;
	model: string;
	effort: Effort;
	head?: string;
	resetEpoch: number;
	/** Tool results in the turn when it escalated: the same error streak never escalates twice. */
	escalatedAt?: number;
}

export interface RouteInput {
	reason: ModelRouteRequest["reason"];
	messages: readonly Message[];
	requested?: string;
	state?: RouterState;
	failed?: { model: string; level?: string };
	resetEpoch: number;
	now: number;
	classify: () => Promise<Classification>;
}

export interface RouteDecision {
	model: string;
	effort: Effort;
	state?: RouterState;
	classification?: Classification;
	cachePreserved?: boolean;
	escalated?: boolean;
	idleMs?: number;
}

const isRouted = (model: string | undefined): model is string => model === SONNET || model === OPUS;

function effortOf(value: string | undefined): Effort | undefined {
	return value === "low" || value === "medium" || value === "high" || value === "xhigh" || value === "max"
		? value
		: undefined;
}

function effortFor(tier: Tier, requested?: string): Effort {
	if (tier === "quick") return "low";
	if (tier === "standard") return "medium";
	return requested === "xhigh" || requested === "max" ? requested : "high";
}

/** The conversation's first message: a different one means it was compacted. */
function headOf(messages: readonly Message[]): string | undefined {
	const first = messages.find(({ role }) => role !== "system");
	return first && `${first.role}:${first.timestamp}`;
}

/** The last successful answer: its model and when it ended. */
function lastAnswer(messages: readonly Message[]) {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") continue;
		return {
			model: message.provider === ANTHROPIC_PROVIDER && isRouted(message.model) ? message.model : undefined,
			endMs: message.timestamp + (message.durationMs ?? 0),
		};
	}
	return undefined;
}

function toolResultsThisTurn(messages: readonly Message[]) {
	const lastUser = messages.findLastIndex((message) => message.role === "user");
	return messages.slice(lastUser + 1).filter((message) => message.role === "toolResult");
}

export async function decideRoute(input: RouteInput): Promise<RouteDecision> {
	if (input.reason === "direct") return { model: SONNET, effort: "low" };
	if (input.reason === "retry" && isRouted(input.failed?.model)) {
		const { model, level } = input.failed!;
		return { model, effort: effortOf(level) ?? (model === OPUS ? "high" : "medium"), state: input.state };
	}

	const { messages, resetEpoch } = input;
	const head = headOf(messages);
	const prev = lastAnswer(messages);
	const idleMs = prev && Math.max(0, input.now - prev.endMs);
	const state = input.state?.resetEpoch === resetEpoch ? input.state : undefined;
	const reset = input.state !== undefined && state === undefined;
	const compacted = state?.head !== undefined && state.head !== head;

	if (input.reason === "user" || state === undefined) {
		const classification = await input.classify();
		const { tier } = classification;
		const effort = effortFor(tier, input.requested);
		const warmModel =
			!reset && !compacted && idleMs !== undefined && idleMs < CACHE_IDLE_TTL_MS ? prev?.model : undefined;
		const model = warmModel === OPUS || tier === "complex" ? OPUS : SONNET;
		return {
			model,
			effort,
			state: { phase: "planning", tier, model, effort, head, resetEpoch },
			classification,
			...(model === warmModel ? { cachePreserved: true } : {}),
			...(idleMs === undefined ? {} : { idleMs }),
		};
	}

	const results = toolResultsThisTurn(messages);

	// Opus planned and made its first change: lower the effort, not the model.
	const edited = results.some(
		(message) =>
			(EDIT_TOOLS.has(message.toolName) && !message.isError) ||
			message.nestedCalls?.calls.some((call) => EDIT_TOOLS.has(call.name) && call.status === "ok"),
	);
	if (state.phase === "planning" && state.model === OPUS && edited) {
		const effort: Effort = state.effort === "low" ? "low" : "medium";
		return {
			model: OPUS,
			effort,
			state: { ...state, phase: "implementation", effort, head },
			cachePreserved: true,
		};
	}

	// Sonnet hit two tool errors in a row: more effort first; if it happens again, Opus.
	const failing = results.length >= 2 && results.slice(-2).every((message) => message.isError);
	const newStreak = results.length >= (state.escalatedAt ?? 0) + 2;
	if (state.model === SONNET && failing && newStreak) {
		const strong = state.effort !== "low" && state.effort !== "medium";
		const model = strong ? OPUS : SONNET;
		return {
			model,
			effort: "high",
			state: { ...state, phase: "planning", model, effort: "high", head, escalatedAt: results.length },
			escalated: true,
			...(model === SONNET ? { cachePreserved: true } : {}),
		};
	}

	return { model: state.model, effort: state.effort, state };
}

const CLASSIFIER_PROMPT = `Classify the current user request into one complexity tier. Use the previous user message only to resolve references.
Reply with ONLY one lowercase word: quick, standard, or complex.
- quick: simple factual questions, greetings, status checks, or trivial one-line edits
- standard: ordinary features, SQL/data models, bug fixes, reviews, or tool-based analysis
- complex: architecture design, subtle debugging, cross-cutting refactors, or multi-step planning`;

function messageText(message: Message): string {
	const content = message.content ?? "";
	if (typeof content === "string") return content;
	return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

/** Replaces a skill's body with its name, so long instructions don't count as complexity. */
export function sanitizeSkillInvocation(text: string): string {
	return text.replace(/<skill\s+name="([^"]+)"[^>]*>[\s\S]*?<\/skill>\s*/g, "[skill: $1]\n").trim();
}

/** What the classifier sees: the current user message and up to 2,000 characters of the previous one. */
export function recentUserText(messages: readonly Message[]): string {
	const [current = "", previous = ""] = messages
		.filter((message) => message.role === "user")
		.slice(-2)
		.reverse()
		.map((message) => sanitizeSkillInvocation(messageText(message)));
	if (!current) return "";
	const prompt = current.slice(0, 16_000);
	return previous ? `${prompt}\n\nPrevious user message (context only):\n${previous.slice(0, 2_000)}` : prompt;
}

export function parseTier(answer: string): Tier | undefined {
	return answer.toLowerCase().match(/\b(quick|standard|complex)\b/)?.[1] as Tier | undefined;
}

/** Haiku without thinking, tools or cache. An error or a timeout counts as `standard`. */
export async function classifyWithHaiku(
	messages: readonly Message[],
	ctx: Pick<ExtensionContext, "modelRegistry">,
	signal?: AbortSignal,
): Promise<Classification> {
	const started = Date.now();
	const fail = (fallbackReason: string): Classification => ({
		tier: "standard",
		classifyMs: Date.now() - started,
		fallback: true,
		fallbackReason,
	});
	const prompt = recentUserText(messages);
	if (!prompt) return fail("empty_prompt");
	const model = ctx.modelRegistry.find(ANTHROPIC_PROVIDER, HAIKU) as Model<Api> | undefined;
	if (!model) return fail("no_model");

	const timeout = AbortSignal.timeout(CLASSIFY_TIMEOUT_MS);
	const context: Context = {
		messages: [
			{ role: "system", content: CLASSIFIER_PROMPT, timestamp: started },
			{ role: "user", content: prompt, timestamp: started },
		],
	};
	try {
		const answer = await ctx.modelRegistry
			.stream(model, context, {
				maxTokens: 16,
				cacheRetention: "none",
				signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
				onPayload: (payload) => {
					const { output_config: _effort, ...rest } = payload as Record<string, unknown>;
					return { ...rest, thinking: { type: "disabled" }, max_tokens: 16 };
				},
			})
			.result();
		signal?.throwIfAborted();
		if (timeout.aborted) return fail("timeout");
		if (answer.stopReason === "error" || answer.stopReason === "aborted") return fail("error");
		const tier = parseTier(answer.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" "));
		return tier ? { tier, classifyMs: Date.now() - started, fallback: false } : fail("unparseable");
	} catch (error) {
		if (signal?.aborted) throw error;
		return fail(timeout.aborted ? "timeout" : "error");
	}
}

let telemetry: Promise<unknown> = Promise.resolve();
function record(event: Record<string, unknown>) {
	const path = process.env.CLAUDE_ROUTER_TELEMETRY_PATH?.trim() || DEFAULT_TELEMETRY_PATH;
	if (path === "off") return;
	const line = `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`;
	telemetry = telemetry
		.then(() => mkdir(dirname(path), { recursive: true }))
		.then(() => appendFile(path, line, "utf8"))
		.catch(() => undefined);
}

function currentResetEpoch(ctx: ExtensionContext): number {
	return ctx.sessionManager
		.getBranch()
		.filter((entry) => entry.type === "custom" && entry.customType === RESET_ENTRY_TYPE).length;
}

export default function (pi: ExtensionAPI) {
	let last: Classification | undefined;

	pi.registerVirtualModel<RouterState>({
		provider: ROUTER_PROVIDER,
		id: ROUTER_MODEL_ID,
		name: "Claude Auto",
		// The selected level is the effort of `complex` turns.
		thinkingLevels: ["high", "xhigh", "max"],
		contextWindow: 1_000_000,
		maxTokens: 128_000,
		async route(request, ctx) {
			const decision = await decideRoute({
				reason: request.reason,
				messages: request.messages,
				requested: request.thinkingLevel,
				state: request.state,
				failed: request.failed && { model: request.failed.model.id, level: request.failed.thinkingLevel },
				resetEpoch: request.reason === "direct" ? 0 : currentResetEpoch(ctx),
				now: Date.now(),
				classify: async () => {
					last = await classifyWithHaiku(request.messages, ctx, request.signal);
					return last;
				},
			});
			const model = ctx.modelRegistry.find(ANTHROPIC_PROVIDER, decision.model);
			if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) {
				throw new Error(
					`claude-router: ${ANTHROPIC_PROVIDER}/${decision.model} is not available (run /login anthropic)`,
				);
			}

			const { classification } = decision;
			record({
				event: "route",
				sessionId: ctx.sessionManager.getSessionId(),
				reason: request.reason,
				phase: request.reason === "direct" ? "direct" : decision.state?.phase,
				tier: decision.state?.tier,
				model: decision.model,
				effort: decision.effort,
				idleMs: decision.idleMs,
				cachePreserved: decision.cachePreserved,
				escalated: decision.escalated,
				...(classification && {
					classifier: HAIKU,
					classifyMs: classification.classifyMs,
					fallback: classification.fallback,
					fallbackReason: classification.fallbackReason,
				}),
			});
			return { model, thinkingLevel: decision.effort, state: decision.state };
		},
	});

	pi.registerCommand("claude-router", {
		description: "Claude router: /claude-router status | /claude-router reset",
		getArgumentCompletions: (prefix) => {
			const items = [
				{ value: "status", label: "status — last classification" },
				{ value: "reset", label: "reset — pick the model again on the next turn" },
			].filter(({ value }) => value.startsWith(prefix.trim().toLowerCase()));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			if (args.trim().toLowerCase() === "reset") {
				pi.appendEntry(RESET_ENTRY_TYPE, {});
				ctx.ui.notify("Claude router reset: the next turn picks the model again.", "info");
				return;
			}
			const detail = last
				? `${last.tier} in ${last.classifyMs} ms${last.fallback ? ` (fallback: ${last.fallbackReason})` : ""}`
				: "nothing classified yet";
			ctx.ui.notify(`Claude router · last classification: ${detail}`, "info");
		},
	});
}
