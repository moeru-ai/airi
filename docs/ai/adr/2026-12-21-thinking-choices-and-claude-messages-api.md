# Thinking choices for each model, and Claude on the Messages API

Status: accepted, implemented.

## Context

**Settings → Modules → Consciousness** has one Thinking switch for all chat models.

- A level name means a different depth on each model. Kimi K3, GLM-5.3, MiniMax M4, and Claude Opus 5.5 always think. Grok 4.7 rejects the effort `none`.
- The pinned xsAI catalog (`@xsai-ext/providers-data`) lists the effort levels, the thinking switch, and the default of each model.
- On its Chat Completions endpoint, Claude ignores `reasoning_effort` and `strict`, and returns no thinking. Its Messages API takes `output_config.effort` and `thinking`.
- The Messages API binds each thinking block to the system prompt, the tools, and the messages before it. A change to any of them fails the block with a 400 error.
- AIRI builds the system prompt again before each turn and each step. A tool that writes a memory or edits the character changes it inside a turn.
- A synced action that runs in the leader window fails after five minutes. A composer that waits for the whole reply through one shows a long reply as a failed send.

Related issue: #3451.

## Decision

### The catalog gives the choices of each model

- `capabilities.chat.reasoning.of(model, config)` returns the thinking choices of a model and its default. Stage passes the saved provider config.
- A thinking mode in the provider settings, for example of DeepSeek or Ollama, names the default.
- `catalogReasoning` reads the choices from the catalog: the effort levels, and Off when the model can turn thinking off. A provider without levels offers On and Off.
- `resolveReasoning` maps a choice to one that the model accepts. Off becomes the lowest level on a model that always thinks. On becomes `medium`, or `high` on a model without `medium`.
- A provider without these controls sends requests without a thinking field.

### Each model keeps its own choice

- The settings store keeps one choice for each provider and model, at the profile key `consciousness.reasoning-levels`. Backups carry it.
- **Model default** sends no choice. The model, or the thinking mode in the provider settings, decides.
- A model without its own choice follows the stored Thinking switch. The switch maps to the choices of the model, so a request can carry other fields than on main. For example, Off on Grok 4.7 sends `low`.
- `reasoningOf` in the consciousness store resolves the choices, the default, and the requested choice once. The settings page and each request read this one result.
- On OpenRouter, a model that must think gets the provider default for Off.

### Claude uses the Messages API

- The Anthropic provider uses the `messages` protocol by default. A gateway that serves only Chat Completions can select `chat-completions` in the provider settings.
- A model gets levels when the catalog lists a default effort, or effort levels without a token budget. The catalog lists a token budget for Claude 4.6 and older, and Claude 4.5 rejects adaptive thinking.
- A chosen level turns on adaptive thinking with `display: 'summarized'`, so the chat shows the thinking. A model whose catalog lists a default effort asks for the summary also without a choice. The catalog lists no default for Claude Opus 5, Sonnet 5, and Fable 5, so their thinking text stays hidden without a choice.
- Off sends `thinking: { type: 'disabled' }` on a model that allows it. On Chat Completions, the provider offers no levels.
- `fitRequest` applies the catalog entry of the model. It sets the output limit, removes `strict` from tools, and replaces a forced tool choice or sampling setting that the model rejects.
- A request leaves out the thinking of earlier turns. The API allows this outside a tool loop, and the system prompt of AIRI changes between turns.
- The connection test sends its probe through the selected protocol.
- When a step inside a turn fails the binding check, the request goes again once with `thinking.block_binding.prefix_mismatch_behavior: 'drop_block'`. The API then drops the blocks that fail the check.

### A message counts as sent when the chat stores it

- `chatStore.submit` resolves when the chat stores the message. The chat composers and the spotlight window use it.
- A reply that fails after this shows as an error message in the chat. The composer stays empty.
- `chatStore.replyOf(receipt)` waits for the end of the turn. It returns the finished reply, which carries the turn id, or the error of the turn. The spotlight window shows the result.
- A reply that broke off keeps its text in the chat. The spotlight window shows the error after it.

## Not decided

- Claude models with a token budget in the catalog, 4.6 and older, show no thinking choices.
- An append-only context for Claude. It keeps the thinking of earlier turns, and needs one fixed system prompt and tool list for each chat.
- Retry, tool rerun, and the context bridge wait for the whole reply through a synced action. A reply longer than five minutes logs a timeout in the console.

## Consequences

- The settings page lists the levels of the selected model, with its default level. A model without controls shows a note.
- Claude shows its thinking, and tools with strict schemas work on Claude.
- A long reply keeps its message marked as sent.

## References

- [Effort](https://platform.claude.com/docs/en/build-with-claude/effort)
- [Extended thinking](https://platform.claude.com/docs/en/build-with-claude/thinking)
- [Prefix checks on thinking blocks](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks)
- [Fix a thinking block bound to a different conversation](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/fix-bound-to-a-different-conversation)
