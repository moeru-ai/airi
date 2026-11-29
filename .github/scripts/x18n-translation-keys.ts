import type { Plugin, Scanner } from '@x18n/cli'
import type { SFCTemplateBlock } from 'vue/compiler-sfc'

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { babelParse, parse, walk } from 'vue/compiler-sfc'

type Usage = Awaited<ReturnType<Scanner['scan']>>['usages'][number]
type Program = ReturnType<typeof babelParse>['program']
type Expression = Extract<Program['body'][number], { type: 'ExpressionStatement' }>['expression']
type Syntax = Program | Program['body'][number] | Expression | Extract<Expression, { type: 'ObjectExpression' }>['properties'][number] | Extract<Program['body'][number], { type: 'VariableDeclaration' }>['declarations'][number]
type TemplateLiteral = Extract<Expression, { type: 'TemplateLiteral' }>
type TemplateNode = NonNullable<SFCTemplateBlock['ast']>['children'][number]

/** The translate functions of vue-i18n that take a key first. */
const TRANSLATE = new Set(['t', '$t', 'te', '$te', 'tm', '$tm'])

/** A piece of code and its place in the file. */
interface Code {
  program: Program
  /** The file offset of a node that starts at 0. */
  offset: number
  inTemplate: boolean
}

/** The names of one file that a key can use. */
interface Names {
  /** String constants, such as `const KEY = 'settings.pages.account'`. */
  constants: Map<string, string>
  /** Translation helpers with the prefix that they add, such as `const tn = (key: string) => t(`prefix.${key}`)`. */
  helpers: Map<string, string>
}

/** The text of a key expression. It is incomplete when a part of it is known only at runtime. */
interface KeyText {
  text: string
  complete: boolean
  /** A constant of the file gave a part of the text. */
  fromConstant: boolean
  /** The place of the text inside its quotes. */
  start: number
  end: number
}

function visit(root: Syntax, enter: (node: Syntax) => void) {
  // `walk` has the types of estree. It reads the children of a Babel node in the same way.
  walk(root as unknown as Parameters<typeof walk>[0], {
    enter(node) {
      enter(node as unknown as Syntax)
    },
  })
}

function parseScript(content: string, offset: number, jsx: boolean): Code {
  const plugins = jsx ? ['typescript' as const, 'jsx' as const] : ['typescript' as const]
  return { program: babelParse(content, { sourceType: 'module', plugins, errorRecovery: true }).program, offset, inTemplate: false }
}

/** Reads a template expression. A handler can hold statements, and the left side of a `v-for` is not an expression. */
function parseTemplateExpression(content: string, offset: number): Code | undefined {
  for (const [source, shift] of [[`(${content})`, 1], [content, 0]] as const) {
    try {
      return { program: babelParse(source, { sourceType: 'module', plugins: ['typescript'] }).program, offset: offset - shift, inTemplate: true }
    }
    catch {}
  }
  return undefined
}

function templateText(node: TemplateLiteral, constants: Names['constants']): KeyText {
  const read: KeyText = { text: '', complete: true, fromConstant: false, start: (node.start ?? 0) + 1, end: (node.end ?? 0) - 1 }
  for (const [index, quasi] of node.quasis.entries()) {
    read.text += quasi.value.cooked ?? quasi.value.raw
    const expression = node.expressions[index]
    if (!expression)
      continue
    const value = expression.type === 'Identifier' ? constants.get(expression.name) : undefined
    if (value === undefined)
      return { ...read, complete: false }
    read.text += value
    read.fromConstant = true
  }
  return read
}

/** Every key that an expression can show. An expression that only the runtime knows gives none. */
function keyTexts(node: Expression, constants: Names['constants']): KeyText[] {
  if (node.type === 'StringLiteral')
    return [{ text: node.value, complete: true, fromConstant: false, start: (node.start ?? 0) + 1, end: (node.end ?? 0) - 1 }]
  if (node.type === 'TemplateLiteral')
    return [templateText(node, constants)]
  if (node.type === 'Identifier') {
    const value = constants.get(node.name)
    return value === undefined ? [] : [{ text: value, complete: true, fromConstant: true, start: node.start ?? 0, end: node.end ?? 0 }]
  }
  if (node.type === 'ConditionalExpression')
    return [...keyTexts(node.consequent, constants), ...keyTexts(node.alternate, constants)]
  if (node.type === 'TSAsExpression' || node.type === 'TSNonNullExpression' || node.type === 'ParenthesizedExpression')
    return keyTexts(node.expression, constants)
  return []
}

/**
 * The prefix that a translation helper adds to its first parameter.
 *
 * Only a helper that ends its key with the parameter has a prefix. For `t(`modules.${id}.title`)`, x18n counts each key
 * under `modules` as used.
 */
function helperPrefix(node: Syntax, constants: Names['constants']): string | undefined {
  if (node.type !== 'ArrowFunctionExpression' && node.type !== 'FunctionExpression' && node.type !== 'FunctionDeclaration')
    return undefined
  const [param] = node.params
  const returned = node.body.type !== 'BlockStatement'
    ? node.body
    : node.body.body.length === 1 && node.body.body[0].type === 'ReturnStatement' ? node.body.body[0].argument : undefined
  if (param?.type !== 'Identifier' || returned?.type !== 'CallExpression' || returned.callee.type !== 'Identifier' || !TRANSLATE.has(returned.callee.name))
    return undefined
  const [key] = returned.arguments
  const last = key?.type === 'TemplateLiteral' ? key.expressions.at(-1) : undefined
  if (key?.type !== 'TemplateLiteral' || last?.type !== 'Identifier' || last.name !== param.name || key.quasis.at(-1)?.value.raw !== '')
    return undefined
  const { text } = templateText(key, new Map([...constants, [param.name, '']]))
  return text.endsWith('.') ? text.slice(0, -1) : undefined
}

/** Reads the names of a file. A name with two different values is left out, because the scan does not follow scopes. */
function namesOf(scripts: Code[]): Names {
  const declarations: Array<[name: string, value: Syntax]> = []
  for (const { program } of scripts) {
    visit(program, (node) => {
      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init)
        declarations.push([node.id.name, node.init.type === 'TSAsExpression' ? node.init.expression : node.init])
      else if (node.type === 'FunctionDeclaration' && node.id)
        declarations.push([node.id.name, node])
    })
  }

  const collect = (read: (value: Syntax) => string | undefined) => {
    const found = new Map<string, string>()
    const unclear = new Set<string>()
    for (const [name, node] of declarations) {
      const value = read(node)
      if (value === undefined || (found.has(name) && found.get(name) !== value))
        unclear.add(name)
      else
        found.set(name, value)
    }
    unclear.forEach(name => found.delete(name))
    return found
  }

  const constants = collect((node) => {
    if (node.type === 'StringLiteral')
      return node.value
    return node.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked ?? undefined : undefined
  })
  return { constants, helpers: collect(node => helperPrefix(node, constants)) }
}

/** The usages of one piece of code that the scanners of x18n do not report. */
function usagesOf({ program, offset, inTemplate }: Code, names: Names, isKey: (text: string) => boolean): Usage[] {
  const usages: Usage[] = []
  const report = (key: KeyText, kind: Usage['kind'], keyPrefix?: string) => {
    if (!key.complete && !key.text && !keyPrefix)
      return
    usages.push({
      raw: key.text,
      range: { start: key.start + offset, end: key.end + offset },
      kind,
      dynamic: key.complete ? false : 'prefix',
      ...keyPrefix === undefined ? {} : { keyPrefix },
    })
  }

  visit(program, (node) => {
    if (node.type === 'CallExpression' && node.callee.type === 'Identifier') {
      const [argument] = node.arguments
      if (!argument || argument.type === 'SpreadElement' || argument.type === 'ArgumentPlaceholder')
        return
      const prefix = names.helpers.get(node.callee.name)
      if (prefix !== undefined) {
        for (const key of keyTexts(argument, names.constants))
          report(key, 'call', prefix)
      }
      else if (TRANSLATE.has(node.callee.name)) {
        for (const key of keyTexts(argument, names.constants)) {
          // x18n reads a key without a constant in each place, and a constant alone in a script.
          if (key.fromConstant && (inTemplate || argument.type !== 'Identifier'))
            report(key, 'call')
        }
      }
    }
    // Code gives a key to a component or a table in a field such as `titleKey`.
    if (node.type === 'ObjectProperty' && !node.computed) {
      const name = node.key.type === 'Identifier' ? node.key.name : node.key.type === 'StringLiteral' ? node.key.value : ''
      if (!name.endsWith('Key'))
        return
      for (const key of keyTexts(node.value as Expression, new Map())) {
        if (key.complete && isKey(key.text))
          report(key, 'constant')
      }
    }
  })
  return usages
}

/** The usages in the template of a component. */
function templateUsages(node: TemplateNode, names: Names, isKey: (text: string) => boolean): Usage[] {
  const usages: Usage[] = []
  const read = (content: string, offset: number) => {
    const code = content.trim() ? parseTemplateExpression(content, offset) : undefined
    if (code)
      usages.push(...usagesOf(code, names, isKey))
  }

  if ('content' in node && typeof node.content === 'object' && 'content' in node.content && typeof node.content.content === 'string')
    read(node.content.content, node.content.loc.start.offset)
  if ('props' in node) {
    for (const prop of node.props) {
      if (!('value' in prop)) {
        if ('exp' in prop && prop.exp && 'content' in prop.exp && typeof prop.exp.content === 'string')
          read(prop.exp.content, prop.exp.loc.start.offset)
      }
      else if (prop.value && /(?:-key|Key)$/.test(prop.name) && isKey(prop.value.content)) {
        const start = prop.value.loc.start.offset + 1
        usages.push({ raw: prop.value.content, range: { start, end: start + prop.value.content.length }, kind: 'constant', dynamic: false })
      }
    }
  }
  if ('children' in node) {
    for (const child of node.children) {
      if (typeof child === 'object' && 'loc' in child)
        usages.push(...templateUsages(child as TemplateNode, names, isKey))
    }
  }
  return usages
}

/** The keys in a `<route lang="yaml">` block, such as `titleKey: settings.pages.account.title`. */
function routeUsages(content: string, offset: number, isKey: (text: string) => boolean): Usage[] {
  return [...content.matchAll(/^[ \t]*\w+Key:[ \t]*['"]?([\w.-]+)/gm)].filter(([, key]) => isKey(key)).map((match): Usage => {
    const end = offset + match.index + match[0].length
    return { raw: match[1], range: { start: end - match[1].length, end }, kind: 'constant', dynamic: false }
  })
}

/**
 * Finds the translation keys that the scanners of x18n cannot follow.
 *
 * Use when:
 * - The x18n configuration checks this repository, beside the `vue-i18n` preset.
 *
 * Expects:
 * - `namespaces` lists the first segments of the keys, such as `settings`. A string in a `titleKey` field is a key only
 *   when it starts with one of them.
 *
 * It reports:
 * - A key that a translation helper completes, such as `tn('title')` for `` const tn = key => t(`prefix.${key}`) ``.
 * - A key built from a string constant of the file, such as `` t(`${KEY}.title`) ``.
 * - A key in a field, an attribute, or a route field whose name ends with `Key`.
 */
export function translationKeys({ namespaces }: { namespaces: readonly string[] }): Plugin {
  const known = new Set(namespaces)
  const isKey = (text: string) => /^[a-z][\w-]*(?:\.[\w-]+)+$/i.test(text) && known.has(text.slice(0, text.indexOf('.')))
  // NOTICE:
  // x18n keeps scan results in `node_modules/.cache/x18n`, and the key of an entry holds only the scanner ids.
  // Without the hash, a change of this file keeps the old results of each file that did not change.
  // Source: `scanSignature` in @x18n/core 0.1.5.
  // Remove the hash when the cache key holds the version of a plugin.
  const version = createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex').slice(0, 8)

  return {
    name: 'airi-translation-keys',
    scanners: [{
      id: `airi-translation-keys-${version}`,
      extensions: ['vue', 'ts', 'tsx'],
      scan(file) {
        if (file.extension !== 'vue') {
          const code = parseScript(file.text, 0, file.extension === 'tsx')
          return { usages: usagesOf(code, namesOf([code]), isKey) }
        }

        const { descriptor } = parse(file.text, { filename: file.path, sourceMap: false, ignoreEmpty: false })
        const scripts = [descriptor.script, descriptor.scriptSetup]
          .filter(script => script !== null)
          .map(script => parseScript(script.content, script.loc.start.offset, script.lang === 'tsx'))
        const names = namesOf(scripts)
        return {
          usages: [
            ...scripts.flatMap(code => usagesOf(code, names, isKey)),
            ...(descriptor.template?.ast?.children ?? []).flatMap(node => templateUsages(node, names, isKey)),
            ...descriptor.customBlocks.filter(block => block.type === 'route').flatMap(block => routeUsages(block.content, block.loc.start.offset, isKey)),
          ],
        }
      },
    }],
  }
}
