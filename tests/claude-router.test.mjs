import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	CACHE_IDLE_TTL_MS,
	classifyWithHaiku,
	decideRoute,
	OPUS,
	parseTier,
	recentUserText,
	SONNET,
} from '../extensions/claude-router.ts';

const T0 = 1_000_000_000;
const user = (content = 'x', timestamp = T0) => ({ role: 'user', content, timestamp });
const answer = (model, tokens = 1_000) => ({
	role: 'assistant',
	content: [],
	provider: 'anthropic',
	model,
	stopReason: 'stop',
	timestamp: T0,
	durationMs: 0,
	usage: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const tool = (toolName, isError = false, nestedCalls) => ({
	role: 'toolResult',
	toolName,
	isError,
	content: [],
	nestedCalls,
});
const state = (over = {}) => ({
	phase: 'planning',
	tier: 'standard',
	model: SONNET,
	effort: 'medium',
	head: `user:${T0}`,
	resetEpoch: 0,
	...over,
});

async function pick(messages, tier, over = {}) {
	let calls = 0;
	const r = await decideRoute({
		reason: 'user',
		messages,
		resetEpoch: 0,
		now: T0 + 1_000,
		classify: async () => {
			calls++;
			return { tier, classifyMs: 1, fallback: false };
		},
		...over,
	});
	return { ...r, calls, got: [r.model, r.effort] };
}

test('a cold turn: the tier picks model and effort', async () => {
	assert.deepEqual((await pick([user()], 'quick')).got, [SONNET, 'low']);
	assert.deepEqual((await pick([user()], 'standard')).got, [SONNET, 'medium']);
	assert.deepEqual((await pick([user()], 'complex')).got, [OPUS, 'high']);
	assert.deepEqual((await pick([user()], 'complex', { requested: 'max' })).got, [OPUS, 'max']);
	assert.deepEqual((await pick([user()], 'quick', { requested: 'max' })).got, [SONNET, 'low']);
});

test('direct and retry are not classified', async () => {
	const direct = await pick([user()], 'complex', { reason: 'direct' });
	assert.deepEqual([...direct.got, direct.calls], [SONNET, 'low', 0]);
	const retry = await pick([user()], 'quick', { reason: 'retry', failed: { model: OPUS, level: 'xhigh' } });
	assert.deepEqual([...retry.got, retry.calls], [OPUS, 'xhigh', 0]);
});

test('Opus stays while its cache is warm, not once cold, compacted or reset', async () => {
	const messages = [user(), answer(OPUS), user('ok')];
	const warm = await pick(messages, 'quick');
	assert.deepEqual([...warm.got, warm.cachePreserved], [OPUS, 'low', true]);
	assert.deepEqual((await pick(messages, 'quick', { now: T0 + CACHE_IDLE_TTL_MS })).got, [SONNET, 'low']);
	const astra = state({ model: OPUS, effort: 'high' });
	assert.deepEqual((await pick(messages, 'quick', { state: { ...astra, head: 'user:1' } })).got, [SONNET, 'low']);
	assert.deepEqual((await pick(messages, 'quick', { state: astra, resetEpoch: 1 })).got, [SONNET, 'low']);
});

test('an answer from another provider is no warm cache', async () => {
	const other = { ...answer('gpt-6.3-astra'), provider: 'openai-codex' };
	const r = await pick([user(), other, user('ok')], 'standard');
	assert.deepEqual([...r.got, r.cachePreserved], [SONNET, 'medium', undefined]);
});

test('Opus lowers its effort after the first change, inside code mode too', async () => {
	const astra = state({ model: OPUS, effort: 'high', tier: 'complex' });
	const next = (result) => pick([user(), answer(OPUS), result], 'quick', { reason: 'continuation', state: astra });
	const nested = { calls: [{ name: 'write', status: 'ok' }] };
	assert.deepEqual((await next(tool('edit', true))).got, [OPUS, 'high']);
	assert.deepEqual((await next(tool('edit'))).got, [OPUS, 'medium']);
	assert.deepEqual((await next(tool('codemode', false, nested))).got, [OPUS, 'medium']);
});

test('Sonnet escalates on two errors in a row: effort first, then Opus', async () => {
	const go = (results, s) => pick([user(), answer(SONNET), ...results], 'quick', { reason: 'continuation', state: s });
	const err = tool('bash', true);
	assert.deepEqual((await go([err], state())).got, [SONNET, 'medium']);
	const first = await go([err, err], state());
	assert.deepEqual([...first.got, first.escalated], [SONNET, 'high', true]);
	assert.deepEqual((await go([err, err, err], first.state)).got, [SONNET, 'high']);
	const second = await go([err, err, err, err], first.state);
	assert.deepEqual([...second.got, second.escalated], [OPUS, 'high', true]);
	assert.deepEqual((await go([err, tool('bash')], state())).got, [SONNET, 'medium']);
});

test('the classifier reads only user text, a skill as its name', () => {
	const skill = '<skill name="audit" location="/x/SKILL.md">\nLong text\n</skill>\n\ncheck this';
	const text = recentUserText([user('first'), answer(SONNET), tool('bash'), user(skill)]);
	assert.equal(text, '[skill: audit]\ncheck this\n\nPrevious user message (context only):\nfirst');
	assert.equal(parseTier(' Complex.'), 'complex');
	assert.equal(parseTier('unsure'), undefined);
});

test('Haiku runs without thinking or effort, and an error counts as standard', async () => {
	const run = async (result) => {
		let payload;
		const modelRegistry = {
			find: (_provider, id) => ({ id }),
			stream: (_model, _context, options) => {
				payload = options.onPayload({ model: 'm', thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
				return { result: async () => result };
			},
		};
		return { ...(await classifyWithHaiku([user('hi')], { modelRegistry })), payload };
	};
	const ok = await run({ stopReason: 'stop', content: [{ type: 'text', text: 'quick' }] });
	assert.deepEqual([ok.tier, ok.fallback], ['quick', false]);
	assert.deepEqual(ok.payload, { model: 'm', thinking: { type: 'disabled' }, max_tokens: 16 });
	const failed = await run({ stopReason: 'error', content: [] });
	assert.deepEqual([failed.tier, failed.fallbackReason], ['standard', 'error']);
});
