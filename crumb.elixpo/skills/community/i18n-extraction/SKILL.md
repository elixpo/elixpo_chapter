---
name: i18n-extraction
description: Extract hard-coded UI messages for translation using the project's existing i18n stack. Use for requests to add translations or make an interface translatable. For copy editing alone, keep the task in the existing copy or catalog.
license: MIT
---

# Extract UI messages for translation

1. Find the translation stack before editing. Check the dependency manifest and lockfile, locale configuration, nearby translation calls, and source-language catalogs. Confirm which library owns the target UI and how it loads namespaces, resolves missing messages, and generates catalog or type files. In a monorepo, check the target package's configuration. If there is no established stack for that package, report the gap and ask before adding a dependency.
2. Inventory user-facing strings in scope. Check visible text, errors, placeholders, accessible names, and dynamic text. Keep identifiers, protocol values, and machine-readable output stable. Reuse an existing key only when the message has the same meaning, context, and interpolation variables. Follow the local naming convention for new keys. Keep keys stable when wording changes and supply context for short or ambiguous labels.
3. Put the full sentence or phrase in a single message. Pass names and counts as typed variables so translators can reorder them. Use the project's rich-text mechanism for links or emphasis and its locale-aware formatters for dates, times, numbers, and currencies. Keep accessible text in the same extraction scope as the visible UI.
4. Use the library's locale-aware plural selection with a numeric count. Supply the fallback form the format requires, then add other plural categories according to each target locale. Keep zero-specific wording only when the product calls for it. Review placeholder names and types across variants.
5. Follow the repo's source-catalog workflow and run its existing extraction, compile, type generation, or locale validation commands as applicable. Check the UI in the source locale and a second locale, including counts 0, 1, and 2. Where supported, also test a locale with extra plural categories, a long translation, and right-to-left layout. Check that no key or raw placeholder appears on screen. Report any locales or checks that remain pending.

## Plural examples

For a project using i18next's current JSON format, define the forms in the existing namespace and pass a numeric `count`.

```json
{
  "downloads.remaining_one": "{{count}} download remaining",
  "downloads.remaining_other": "{{count}} downloads remaining"
}
```

```js
t("downloads.remaining", { count: remaining });
```

Match the project's catalog layout and key separator. A project using nested keys would put `remaining_one` and `remaining_other` under `downloads`.

For a project already using ICU MessageFormat, keep the selector and all variants in a single message. Here `=0` is an explicit product message, `one` is locale-dependent, and `other` supplies the fallback.

```text
{count, plural, =0 {All downloads finished} one {# download remaining} other {# downloads remaining}}
```

With Fluent, use a selector on the count and a default variant such as `*[other]`. With gettext, follow the repo's `ngettext` and catalog plural-form conventions. Preserve the placeholder conventions of the active library.

References: [i18next plurals](https://www.i18next.com/translation-function/plurals), [ICU syntax](https://formatjs.github.io/docs/core-concepts/icu-syntax/), [Fluent selectors](https://projectfluent.org/fluent/guide/selectors.html).

## Translator handoff

List each new key and its namespace or catalog path, source text, screen and usage context, variables with their types, and plural variants. Mark any target locales awaiting translation. Call out any intentionally reused keys separately so the list identifies the exact translation work.
