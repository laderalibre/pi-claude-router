# pi-claude-router

A virtual model (`claude-router/claude-auto`) for [Pi](https://pi.dev) that sends each turn to **Claude Sonnet 5.6** or **Claude Opus 5.6**, depending on how hard the request is, without throwing away the prompt cache.

See also [pi-gemini-router](https://github.com/laderalibre/pi-gemini-router) and [pi-openai-router](https://github.com/laderalibre/pi-openai-router).

## How it routes

| Turn | Model | Effort |
|---|---|---|
| `quick`: greetings, simple questions, one-line edits | `claude-sonnet-5-6` | `low` |
| `standard`: ordinary features, bug fixes, reviews | `claude-sonnet-5-6` | `medium` |
| `complex`: architecture, subtle debugging, large refactors | `claude-opus-5-6` | `high` (`xhigh` or `max` when selected) |
| Compaction and requests outside the agent loop | `claude-sonnet-5-6` | `low` |

- **Warm cache:** [prompt caches](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) are not shared between models, and moving a conversation to another model writes its cache again. For 290 seconds after Opus's last answer, new turns stay on Opus and only the effort changes. Pi sends that as a [per-message effort](https://platform.claude.com/docs/en/build-with-claude/effort-per-message), which keeps the cached prefix.
- **After the first edit:** Opus continues at `medium`.
- **Two tool errors in a row:** Sonnet goes up to `high`; if it happens again, Opus takes over.

The 290 seconds assume Anthropic's default 5-minute cache lifetime.

## The classifier

Each turn you write is classified by Claude Haiku 5.5 without thinking, on the same `anthropic` provider and credentials. It gets your current message and up to 2,000 characters of the previous one, never answers, tool output or files. If it fails or takes more than 4 seconds, the turn counts as `standard`.

## Install

```bash
pi install git:github.com/laderalibre/pi-claude-router
```

1. Set up Pi's `anthropic` provider: `ANTHROPIC_API_KEY`, or `/login anthropic`. With a Claude subscription, check how Anthropic counts use from third-party apps before relying on it.
2. Pick `claude-auto` with `/model`.

## Commands and configuration

- `/claude-router status`: the last classification.
- `/claude-router reset`: pick the model again on the next turn, even with a warm cache.

| Environment variable | Purpose | Default |
|---|---|---|
| `CLAUDE_ROUTER_TELEMETRY_PATH` | JSONL log of routing decisions; `off` disables it | `~/.pi/agent/logs/claude-router-telemetry.jsonl` |

The log is local. It holds the session id, tier, model, effort and timings, never message text.

## Development

```bash
npm test
```

Requires Node.js `>= 22.19.0` and a Pi version with virtual models. Written against Pi v1.12.0.

This is an unofficial community project, not affiliated with Anthropic.

## License

MIT. See [LICENSE](LICENSE).
