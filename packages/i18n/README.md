# `@proj-airi/i18n`

The translations of every AIRI application, and the helpers that load them.

## Use this package

Import the messages of all locales and give them to `vue-i18n`:

```ts
import messages from '@proj-airi/i18n/locales'
```

Each locale is a folder in `src/locales/`. `en` is the source locale. Crowdin translates it into the other locales.

The path of a YAML file is the start of its keys. The key `title` in `en/tamagotchi/settings.yaml` is `tamagotchi.settings.title`.

## Add or change a key

1. Write the English text in `src/locales/en/`. Do not edit the other locales. Crowdin replaces them.
2. If you add a YAML file, also import it in the `index.ts` of its folder.
3. Run `pnpm i18n:check` in the root of the repository.

## Checks

Two checks run in CI. Each check owns different problems.

| Check | Command | Problems |
| --- | --- | --- |
| x18n | `pnpm i18n:check` | A key that the code uses and English does not define. A key that no code uses. Message syntax. |
| Locale check | `node .github/scripts/check-locales.ts` | The content of the translated locales, for example changed placeholders. |

The x18n configuration is `x18n.config.ts` in the root of the repository.

### Known diagnostics

`.x18n/check-baseline.json` holds the diagnostics that already exist. x18n does not report them, and CI fails only on a new error.

The autofix.ci workflow updates the baseline on each pull request. It drops the diagnostics that no longer occur, and adds the new warnings. If the pull request has a new error, it does not update the baseline. Fix the key.

Do not run `x18n check --update-baseline` or edit the baseline yourself. The update also writes new errors into the baseline, and then CI does not report them.

### Keys that x18n finds

x18n reads a literal key of a translate call, such as `t('stage.message')`. A plugin for this repository, `.github/scripts/x18n-translation-keys.ts`, also finds these keys:

- A key built from a string constant of the same file, for example `` t(`${KEY}.title`) ``.
- A key that a helper of the same file completes, for example `tn('title')` with `` tn = key => t(`prefix.${key}`) ``.
- A key in a field, an attribute, or a route field whose name ends with `Key`, for example `titleKey`.

x18n does not report a missing key in these forms:

- A key that contains a runtime value, for example `` t(`stage.status.${state}`) ``.
- A key that a helper of another file completes, or a helper that does not end its key with its parameter.
- A key in a field with another name, for example `text`.

### Unused keys

x18n cannot see each use of the forms above, so it can report their keys as unused. An unused key is a warning, so it does not fail CI. Before you delete a key that x18n reports, search the code for its parent key.

On a pull request, the i18n locale check shows a warning for each new English key that no code uses. Such a key is often in the wrong file, or the code asks for another key. Find the code that shows the text before you ignore the warning.

## Do not use this package

Do not keep a string that users see in an application or a feature package. Put it here, so that Crowdin and the checks find it.
