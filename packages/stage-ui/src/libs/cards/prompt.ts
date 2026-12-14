import { BUILTINS } from '@openuidev/lang-core'

import { cardLibrary, isReplyOnlyPart, isScriptOnlyPart } from './catalog'

/**
 * How to write a card program: the language, the parts, the built-in functions, and which part fits which data. Tool
 * cards, reply cards, and card scripts share it. Only a reply card can send the next message of the owner, so only its
 * prompt names Suggestions and Input. Only a card script handles presses, so only its prompt names Board and Button.
 *
 * OpenUI's own prompt teaches a chat that builds whole apps. It asks the model to call tools, write Mutations, and use
 * charts and forms of another catalog, so a card prompt of its own describes only what a card uses.
 */
export function cardLanguagePrompt(card: 'reply' | 'tool' | 'script') {
  const { components } = cardLibrary.toSpec()
  const parts = Object.entries(components)
    .filter(([name]) => isScriptOnlyPart(name) ? card === 'script' : card === 'reply' || !isReplyOnlyPart(name))
    .map(([, part]) => part)
  return [
    '## openui-lang',
    '',
    '- Each statement is on its own line: `name = Expression`. The program starts with `root = Card(...)`.',
    '- An expression is a string in double quotes, a number, true, false, null, a list `[...]`, an object `{...}`, a part `Part(arg1, arg2)`, or the name of another statement.',
    '- Arguments are positional. Leave out optional arguments from the end. `name: value` inside a call does not work.',
    '- Every statement except root must be used by another statement. A statement that nothing uses does not draw.',
    '- `+` adds numbers or joins text. `-`, `*`, `/`, `%`, `==`, `!=`, `>`, `<`, `>=`, `<=`, `&&`, `||`, `!`, and `condition ? a : b` work as in JavaScript.',
    '- `item.field` reads a field. On a list it reads the field of every item, so `data.items.price` is the list of prices. `list[0]` reads one item.',
    '',
    '## Parts',
    '',
    'Arguments marked with ? are optional.',
    '',
    ...parts.map(part => part.description ? `${part.signature} — ${part.description}` : part.signature),
    '',
    '## Built-in functions',
    '',
    '- `@Each(list, "item", Part(item.field))` makes one part for each item of the list. Write the part inside @Each, because `item` exists only there.',
    ...Object.values(BUILTINS).map(builtin => `- \`@${builtin.signature}\` — ${builtin.description}`),
    '',
    '## Which part fits',
    '',
    '- The one value that answers the question: a Headline in the Card.',
    '- Several items with the same fields, or a comparison: Table.',
    '- Items that each have their own title, tags, or link: a Stack of Rows.',
    '- The fields of one item: Facts. The numbers that matter most: Stat, several of them in a Grid.',
    '- Amounts of one unit next to each other: Bars. Values over time: Line. A value against its limit: Progress.',
    '- Steps or events in order, for example a schedule or the steps of a recipe: Timeline.',
    '- Text that must stay as it is, for example code or a command output: Code.',
    '- Views of one subject under short names, for example today and tomorrow: Tabs.',
    '- Items of one kind that read best one at a time, for example the days of a forecast: Pages, with a Page for each item, its short title, and an icon.',
    '- Details that most readers skip, for example the full list behind a summary: Fold.',
    ...(card === 'reply' ? ['- The next steps that the owner can take with one tap: Suggestions, last in the card. Something that only the owner knows, for example a date: Input.'] : []),
    '- A title, an icon, and a subtitle on the Card, so the card says what it shows. A tone when a color fits the subject.',
  ].join('\n')
}
