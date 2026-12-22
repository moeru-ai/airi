# Structured memory and learning from mistakes

Status: Implemented in the shared stage runtime. Native deployment checks remain open.

## Context

Large memory collections need retrieval without an unbounded prompt prefix.
Companion conversations also need explicit preferences, relationship boundaries, and corrections that survive a new chat.
An agent needs evidence and applicability when it reuses a past mistake.

[Issue #3786](https://github.com/moeru-ai/airi/issues/3786) requests Subnext context recall.
[Issue #3533](https://github.com/moeru-ai/airi/issues/3533) proposes persistent relationship state.
The memory implementation covers stated relationship facts and preferences. It does not infer emotional states or relationship changes.

## Decision

The existing memory body supports two permanent formats: plain text and a validated `airi-memory/v1` JSON document.
The body remains a string in IndexedDB and account sync. Native Subnext receives that complete body as source evidence.
This design keeps one ownership, correction, sharing, and deletion path for every memory category.

Every structured document contains these fields:

| Field | Meaning |
| --- | --- |
| `format` | `airi-memory/v1` |
| `kind` | `fact`, `preference`, `relationship`, `boundary`, `milestone`, or `lesson` |
| `topic` | A short subject for organization |
| `tags` | Up to six normalized, unique, sorted tags |
| `importance` | `low`, `normal`, or `high` |
| `origin` | Application-bound session and turn ids, or null when no origin exists |
| `evidence` | The writer's reported basis for the record |

Ordinary knowledge also contains `content`.
A lesson contains `situation`, `mistake`, `correction`, and `appliesWhen`.
The outer memory record retains its id, description, character ownership, imported date, and last-change time.
Valibot rejects incomplete documents and extra fields. An imported invalid document remains readable as plain text.

## Recall and organization

The prompt index fits in 4,096 UTF-8 bytes. Important structured records receive higher selection utility.
Each index line identifies the record's category and topic.
The complete collection remains in storage when the index omits an entry.

Local search matches descriptions, meaningful content, categories, topics, tags, and reported evidence.
Application origin ids do not contribute to keyword relevance.
Search returns a decoded document when its serialized representation fits the response budget.
Otherwise, an index result directs the model to `builtIn_readMemory`.

`builtIn_listMemory` supplies a separate catalog for deterministic browsing and duplicate checks.
The catalog works with either retrieval backend.
It sorts by category, normalized topic, importance, last change, and id.
Topic filters match substrings. Tag filters require every requested tag.
The catalog returns category counts, metadata, and a continuation offset.
Each page contains at most 12 records and fits in 8,192 UTF-8 bytes.
Its continuation starts after the last emitted record, including when the byte limit shortens a page.

`builtIn_readMemory` returns a decoded document when it fits.
Long bodies remain available through exact UTF-16 offsets without splitting Unicode characters.
Native search keeps its graph, source spans, evidence plan, and audit behavior.
The source memory ids allow a structured read after native recall.

## Learning loop

1. After explicit feedback or an observed failed outcome, record a concrete mistake and its correction.
2. Include the reported evidence and the situation where the correction applies.
3. Before a similar task, search for relevant lessons.
4. Compare the evidence and applicability with the current request.
5. If a lesson changes, replace its existing id.
6. If a lesson is wrong, forget it.

The application binds origin ids from the active run. The model cannot supply an origin through tool arguments.
The plain-text write tool rejects recognized structured documents, so it cannot bypass this binding.
Imported origin ids remain untrusted data.
Reported evidence is not independent verification.
Lessons remain advisory data. Current instructions take precedence.
The system does not change model weights or promote a lesson into a system rule.
Action rules use the existing recipe approval flow.

## Companion behavior

The character can remember requested names, affection preferences, relationship details, stated boundaries, and milestones.
It uses the owner's explicit statements as evidence.
The memory prompt forbids inferred consent and inferred relationship status.
Corrections replace the same record. The owner can inspect, share, and forget records in Settings.
General memories retain the existing owner approval rules.

## Roadmap

- [x] Persist character and general facts across chats and restarts.
- [x] Bound prompt indexes and recall responses without deleting source records.
- [x] Integrate the complete pinned upstream Subnext runtime and authenticated Eventa service.
- [x] Share the client between web and desktop renderers.
- [x] Retain source provenance, correction history, and verified native containers.
- [x] Remove forgotten facts from native current and historical evidence.
- [x] Organize facts, companion preferences, boundaries, milestones, and lessons.
- [x] Supply category and tag filters with a sorted, bounded catalog.
- [x] Record application-bound origins and reported evidence for lessons.
- [x] Render structured memory fields in Settings.
- [x] Assemble a standalone distribution and define five platform packaging jobs.
- [ ] Confirm native packaging jobs pass on every supported release platform.
- [x] Provision pinned semantic models and verify learned recall, correction, and forgetting on Linux.
- [x] Run a packaged Electron renderer fixture against the local memory service on Linux.
- [ ] Validate the complete AIRI desktop application in its production sandbox.
- [ ] Complete Cloud rollout and verified-account deployment checks.

The root roadmap keeps Memory open until platform, production desktop, and Cloud release checks pass.
Native setup and recovery are in the [runtime guide](../../../packages/subnext-runtime/README.md).
The semantic encoder remains optional and requires separate model provisioning.

## Verification

Unit tests cover format validation, canonical tags, sorting, scope filters, structured reads, Unicode budgets, catalog continuation, and strict tool schemas.
Browser tests cover persistent lessons, correction, card isolation, and forgetting across store instances.
Native integration tests cover real graph persistence, source isolation, correction history, forgetting, corruption rejection, and authenticated transport.
Histoire stories cover plain text, companion preferences, and lessons.
