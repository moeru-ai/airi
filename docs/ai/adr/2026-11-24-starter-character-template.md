# The first character comes from a starter template

Status: accepted

## Context

Each device created the built-in character Iru with the fixed id `default`. That id had three roles:

1. The id of the Iru card. The card could not be deleted, and `initialize` created it again when it was missing.
2. The fallback when no character was selected (`activeCardId || 'default'` in the session store, the conversation drawer, and the chat store).
3. The owner of cloud chats with no character member or with many (`session-store.ts`, the `adopt` step).

Every device creates the card with the same id. Card synchronization must then hide the differences between devices. It sends only the parts that differ from the built-in content in every language (`splitCard` with `builtInVariants`), and it lays the received parts over the built-in content (`joinCard` with `builtInFor`). Each change of the built-in content needs a migration, for example the rename from ReLU to Iru.

The fallback roles also hide data. Cloud chats without one character member appear under Iru. The conversations of a deleted character have no owner, and no list shows them.

Comparable products do not have a special character. SillyTavern copies its bundled characters into the user directory once and records the copy, so a deleted bundled character does not come back. Replika and Kindroid create the first character during sign-up, on the server.

## Decision

- A **starter template** gives the content of the first character. A device that has no cards creates one ordinary card from it, with a random id. The user can edit and delete this card like any other card.
- The client bundles the template (`builtInCard` in the card store). The device creates the card from it, so the Stage starts without a network request and works offline.
- Online, the market delivers the template (decided on 2026-12-06). The market admin panel sets a default character for each language, and Cloud answers `GET /v1/market/defaults/character?locale=` with English as the fallback (`proj-airi/backend` docs/market.md). The bundled template stays as the offline and first-start fallback. A template route in the TypeScript API server was built and then removed, because the market owns this content.
- The client uses a cloud template only when it is in the device language, that is the exact tag or its base language. A Chinese device keeps its bundled Chinese template when Cloud only answers in English.
- The device records the starter card and its parts in the local storage key `airi-card-starter-seed`. A card whose parts still equal the record has no edit by the user.
- Onboarding calls `refreshStarterCard` when the card store is ready and when the user selects a language. An unedited and unused starter card then takes the template in that language: the cloud template when Cloud has one in that language, otherwise the bundled one. A card that an account accepted keeps its content, so a synchronized card never changes with a language. The card store itself makes no request, so it starts and works offline, and its tests never reach Cloud.
- On the first synchronization run of an account on a device, an unedited and unused starter card does not upload when the account already has a card on the server. The run removes it from the device. A new device that signs in to an existing account then has no second Iru.
- A starter card is used when it has a chat with a message from the user, or a memory. Deleting a card deletes its chats and memory (decided on 2026-12-06), so the run keeps a used starter card and uploads it as an ordinary card.
- A device can have no character (decided on 2026-12-06: "没有角色的情况下能够正常处理和显示"). The user can delete the last card, and a synchronization can remove every card. The device then creates no new starter card: `airi-card-starter-created` records the first start, and only a data reset clears it.
- Without a character, the chat, the conversation list, the Stage, the model settings, the scene settings, and the character settings show the empty state `NoCharacterState`. It creates a character from the template, or opens the character settings to create or import one. No chat session, external input, model pick, or spark notification runs without a character.
- The first card that a device without characters gets becomes the active card.
- No code uses an id as a fallback character. A missing selection falls back to the first card. Before `initialize`, the session store opens no conversation.
- A cloud chat without exactly one character member is not adopted. It stays on the server.

### Cards from before this change

Existing devices keep their card with the id `default`. It is now an ordinary card. Two parts stay for it, each marked with a `NOTICE:` comment:

- Synchronization still sends only the parts of `default` that differ from the built-in content, and lays received parts over it. Older clients remove every part of `default` that equals the built-in content. If this client sent the full card, the two versions would remove and send the same parts on every run. Removal condition: no supported client splits `default`, and each device has sent its full card once.
- The migrations of `default` from before Iru and before Avatar Models stay until their own removal conditions.

An older client still recreates `default` after another device deletes it, because its sync skips that removal. The card returns until that client updates.

## Scope

- `packages/stage-ui/src/stores/modules/airi-card.ts`: seeding, refresh, first-run replacement, the last-card rule, the fallback selection.
- `packages/stage-ui/src/stores/chat/session-store.ts`, `stores/chat.ts`, `components/scenarios/chat/components/sessions-drawer.vue`: no fallback character.
- `packages/stage-ui/src/components/scenarios/dialogs/onboarding/step-welcome.vue`: refresh of the starter card.
- `packages/stage-pages/src/pages/settings/airi-card/components/card-detail.vue`: the delete button.

Non-goals:

- The deletion of the chats and memory of a deleted character, and their restore with the card. The owner decided on 2026-12-06 that they go and come back with the card. A separate change implements it.
- The market API for the default character, and its admin panel. They belong to the market backend.
- A server record of which accounts have a starter card. The documents of the account on the server answer that question.

## Module dependency graph

```mermaid
flowchart LR
  Onboarding[step-welcome.vue] --> CardStore[airi-card store]
  CardStore --> DocumentSync[libs/document-sync]
  DocumentSync --> CardsRoute["/api/v1/character-cards"]
  SessionStore[chat session store] --> CardStore
  Drawer[sessions-drawer.vue] --> CardStore
```

## Affected files

```text
docs/ai/adr/2026-11-24-starter-character-template.md
packages/stage-ui/src/
  libs/document-sync/README.md
  stores/modules/airi-card.ts
  stores/chat/session-store.ts
  stores/chat.ts
  components/scenarios/chat/components/sessions-drawer.vue
  components/scenarios/dialogs/onboarding/step-welcome.vue
packages/stage-pages/src/pages/settings/airi-card/components/card-detail.vue
packages/testing-audio/cases/shared/configurations/
```

## Sequence: a new device signs in to an existing account

```mermaid
sequenceDiagram
  participant Device
  participant API as API server
  Device->>Device: initialize: no cards, create starter card S from the bundled template
  Device->>Device: onboarding language zh-Hans: S is unedited, so it takes the zh-Hans template
  Device->>Device: user signs in
  Device->>API: GET /character-cards (first run of this account)
  API-->>Device: the account has live cards
  Device->>API: synchronize without S
  API-->>Device: cards of the account
  Device->>Device: remove S, select the first card of the account
```

## Test plan

- Card store unit tests: a device without cards creates one starter card and selects it. The last card cannot be deleted. Any other card can, and the selection falls back to the first card. A sync removal of every card creates a new starter card. `refreshStarterCard` replaces an unedited starter card and keeps an edited one.
- Card sync browser test: the first run of an account with cards removes the unedited starter card and does not upload it. An edited starter card uploads. A starter card with a user message or a memory stays and uploads.
- Onboarding browser test: a language change gives the unedited starter card the template of that language. An edit stays.
