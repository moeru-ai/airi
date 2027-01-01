# The format of signed recipes

Status: proposed. This document covers the public format and the rules for a client. The service that signs is part of AIRI Cloud.

## Context

An owner can export a recipe as a file and give it to another person. A recipe can hold code. The file says nothing about its author, and a person who gets it cannot see whether someone changed it.

A key pair on the device of the author cannot close this gap. A changed client can make a key pair, write any name, and sign. A key that leaks or gets lost also has no owner who can prove it later.

So the author signs in, and AIRI Cloud signs for the account. Cloud holds the only private key. The desktop app, the web app, and the mobile app verify a file on the device with public keys from their build.

A signed file lives for years. The content hash and the payloads must be final before the first signature.

## Decision

### 1. The token

A token is a JWS in the general JSON form (RFC 7515): one payload, and one signature for each key that signed. A recipe file carries the token of its release as it is.

- The algorithm is ML-DSA-87. RFC 9964 registers it for JOSE, and CNSA 2.0 selects it. NIST IR 8547 disallows P-256 signatures after 2035. A token has about 6 KB for each signature.
- One valid signature of a trusted key is enough. A client ignores a signature of a key that it does not trust.
- The `typ` header names the kind of the token. A client accepts only the kind that it asks for.
- A client ignores a field that it does not know. A change that an old client must not miss takes a new `typ`.
- For an unknown `typ` or an unknown hash rule, a client says that the file needs a newer app. It does not call the file invalid.

| `typ` | Payload | Where a client gets it |
| --- | --- | --- |
| `airi-recipe+jws` | One version of a recipe | In the recipe file |
| `airi-recipe-revocations+jws` | The list of harmful recipes | From Cloud |
| `airi-recipe-key+jws` | The endorsement of a new key | From Cloud, in the list of keys |
| `airi-recipe-key-revocation+jws` | The revocation of a leaked key | From Cloud, in the list of keys |

`src/recipe-signatures.ts` of `@proj-airi/server-sdk-shared` has a Valibot schema for each payload.

### 2. The content hash

A content hash names the version of its rule, the hash function, and the digest, for example `1:sha512:33b2…6954`. The client computes it. A signature request carries this hash and the name, and it does not carry the content. Version 1 of the rule:

1. Read the file with `JSON.parse`. Take an object of its members `format`, `version`, and `recipe`. Keep each key in `recipe` that the reader does not know.
2. Write this object in the canonical form of RFC 8785.
3. Compute the SHA-512 of the UTF-8 bytes.
4. Write `1:sha512:` and the digest as 128 lowercase hexadecimal digits.

The hash covers `format` and `version`, because they decide what the fields of `recipe` mean.

A text with a lone surrogate and a number past the range of a double have no canonical form, so the file has no hash. For a key that occurs twice, `JSON.parse` keeps the last value, and the hash covers this value.

| Step | Example |
| --- | --- |
| File | `{"format":"airi-recipe","version":1,"recipe":{"name":"Water","description":"","instructions":"Ask how many cups.","keywords":["/water"],"note":"8 杯","goal":8.0}}` |
| Canonical form | `{"format":"airi-recipe","recipe":{"description":"","goal":8,"instructions":"Ask how many cups.","keywords":["/water"],"name":"Water","note":"8 杯"},"version":1}` |
| Digest | `33b21b0947493848618a3695643172581b1a589a8031a3e870234342a9edc93bf3df2c24733a8220307bd3c209179cdf56fa3cb04f2af4a2211df7b7e08f6954` |

A new rule takes version 2. Files and blocks with version 1 keep their meaning.

### 3. What a release says

`RecipeReleaseSchema` is the payload. Cloud assigns the recipe id and the version.

- A changed recipe of the same author gets the next version, and `previous` names the content of the version before. A file without a change keeps its version.
- For a recipe of another author, a new recipe starts with the original as its source. `sources` lists the direct source first and the origin last. Each source stays in the list, because its license can demand the credit.
- `license` is an SPDX license expression. `copyright` holds the year of the first version and a name. Both are outside the content hash. A change of either one gives a new version, and the earlier version keeps its terms.
- `author` has a public id and the nickname at that time. A file never holds the user id or the email address. Cloud answers with the current nickname of an author id. After the deletion of the account, it answers with no name.

### 4. Rules for a client

Before an import:

1. Compute the content hash before any change to the recipe, for example the name of a duplicate.
2. Compare the hash with `content`, and the name in the token with the name in the recipe. If either differs, someone changed the recipe after the signature.
3. If the owner is signed in, verify the token with the trusted keys.
4. Compare the content hash, the recipe id, and the author id with the list of revocations. Do not import a recipe that the list covers. If the file waits for a decision of the owner, compare it again before the import.

A client keeps the members `format`, `version`, and `recipe` as they came. It exports an unchanged recipe with them and with its token. So the hash still matches after an import by a client that does not know each key.

Without a sign-in, a client shows the author, the version, and the time as not verified, and it still compares the hash. It does not verify a signature, and it does not ask Cloud for the list of revocations.

A signature says who signed the content, and that the content is the same. It says nothing about whether the recipe is safe, and the interface must not suggest it.

### 5. Trusted keys

A client gets the public keys with its build. The build reads them from the Cloud that the client talks to, and keeps the revocation of each key that leaked. Such a key proves no signature and endorses no key. The client needs it to find the old signatures that need a new one. No person holds a root key.

- For each new key, the keys before it sign an endorsement. A client trusts a new key only with an endorsement of a key that it trusts.
- A key signs its own revocation. A client accepts a revocation only from the key that it names. Another key under the same id says nothing about it.
- A client computes its trusted keys again for each list of keys. It starts with the keys of its build, adds each key that a trusted key endorses, and never goes through a revoked key.
- A client reads the keys together with the revocations. It skips an entry that it does not know and keeps the others.
- A token that only a revoked key signed does not verify. The client sends it to Cloud, and Cloud signs the same payload again if it has a record of it.

### 6. The list of revocations

The list is complete, and the client compares it on the device. So a request does not tell Cloud which recipes an owner has.

- A client never replaces its list with one of a lower `sequence`. Cloud never takes a key off its list, so a client joins the keys of each answer with the keys that it has. An entry without a proof never replaces one with a proof.
- The recipe id and the author id in a token count only when a key of Cloud that the client knows proves them. Anyone can write a token with the ids of another recipe. A leaked key proves them too, so a blocked recipe does not run again after its key leaked. They also count in a release whose content hash has a later rule.
- `issuedAt` tells how old the list is when the network fails.
- After the revocation of a key, a client drops a list that only this key signed.
- A client stops an installed recipe that the list covers, and shows the case and the reason. No code of the recipe runs: no preview, no reading of its storage, and no check of a change that the character proposes.
- A change that waits for the approval of the owner has the block of its recipe. It also has a block of the version that it shows, and of the version that the approval saves. These two differ after the owner edited the recipe meanwhile.
- An approval, a restore, or a backup never puts a blocked version in the place of the current one. The write compares the content that it saves with the list that the device has at that moment. Another window can change both of them after a page showed them. The owner can still read and reject the version.
- A client compares a recipe with the list before each run of its code, because the list can change while the code loads or waits.
- An approval card stays in the chat after the change and the recipe are gone. It keeps the content hash and the token of the version that it shows, so a block still finds that version. While the change waits for the owner, the card also has the blocks of the change. If a card has neither and the client has a list, the card shows the text of its example.

| Scope | Target | Covers |
| --- | --- | --- |
| `release` | Content hash | This content from any author, also in a file without a token |
| `recipe` | Recipe id | Every version of the recipe, also a later one |
| `author` | Author id | Every recipe of the author |

### 7. What a device keeps

- A recipe keeps its token. It is unchanged while its content hash and its name are the ones in the token. No other record on the device, in a backup, or in the account sync says so.
- If another recipe has the name of a recipe, the device gives it a new name and keeps the old one. The file, the signature, and the list of revocations use the old name until someone writes a name for the recipe. That name then is the name everywhere.
- A recipe keeps the `recipe` member of its file when the device cannot write the member again, for example with a key that the client does not know. This also applies to a file without a token, so a later revocation still finds its content. The device uses the member only while it reads as the content of the recipe, because a backup or another device can send any member.
- The export, a signature, and the comparison with the list of revocations read the same content. An unchanged recipe leaves the device with its token, also with one that nothing verified yet. A changed one leaves without a token, and so does one whose token the client knows to be forged.
- A recipe that someone changed after the signature keeps the token after the import. So a signature of the new owner can name the original as the source. A forged token goes.
- Only Cloud says whether an account is the author of a release, and whether it has a record of a release. The client offers a signature for a changed recipe after that answer. The answer holds until the end of the session. It sends each readable token that is not forged as the base, also one of a key that it does not know yet.
- If Cloud refuses a signature or a renewal because of a block, the client shows the case and the reason. Then it reads the list again, and the list decides whether the installed recipe stops.
- A client sends one renewal for a payload at a time. After a refusal, it asks again only when the owner signs, or in the next session. A refusal is about the signed content, so a changed file with the same token does not have the block.
- A signature replaces only the token that the client sent to Cloud. If another device stored a newer token meanwhile, the newer one stays, also a newer signature of the same release.
- The keys and the list of revocations stay on the device after a sign-out. The backup of the recipes and the account sync carry the token of each recipe.

## What a signature cannot stop

- A person can remove the token from a file. The copy has an unknown author until someone signs it, and this person is then its author.
- A changed client can leave out the source and start a new recipe with changed content.
- A blocked person can use another account.

## Non-goals

- A market listing. It can verify the same token.
