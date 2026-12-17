import { createHash } from 'node:crypto'
import { posix } from 'node:path'
import { performance } from 'node:perf_hooks'

import ts from 'typescript'

const root = '/saved'

export interface SourceItem {
  path: string
  text: string
  revision: string
}

export interface Position {
  line: number
  character: number
}

export type NavigationStatus = 'resolved' | 'ambiguous' | 'partial' | 'stale' | 'unavailable'

export interface Location {
  filePath: string
  revision: string
  range: { start: Position, end: Position }
}

export function navigation(status: NavigationStatus, revision = 'unknown', source?: Location, candidates: Location[] = []) {
  return {
    provider: 'typescript-language-service',
    coverage: 'explicit_saved_files',
    status,
    indexRevision: revision,
    ...(source ? { source } : {}),
    candidates,
  }
}

function locate(source: SourceItem, file: ts.SourceFile, span: ts.TextSpan): Location | undefined {
  if (span.length < 0 || span.start < 0 || span.start + span.length > file.text.length)
    return
  return {
    filePath: source.path,
    revision: source.revision,
    range: {
      start: file.getLineAndCharacterOfPosition(span.start),
      end: file.getLineAndCharacterOfPosition(span.start + span.length),
    },
  }
}

export function inVirtualRoot(path: string) {
  return posix.join(root, path)
}

/** TypeScript can resolve only over the captured sources, not the operator's disk. */
export function resolveSaved(items: SourceItem[], source: SourceItem, position: Position, paths: Record<string, string[]>) {
  const files = new Map(items.map(item => [inVirtualRoot(item.path), item]))
  const directories = new Set([root])
  for (const path of files.keys()) {
    let parent = posix.dirname(path)
    while (parent.startsWith(`${root}/`)) {
      directories.add(parent)
      parent = posix.dirname(parent)
    }
  }

  const aliasKeys = Object.keys(paths)
  const options: ts.CompilerOptions = {
    allowJs: true,
    jsx: ts.JsxEmit.Preserve,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true,
    noLib: true,
    types: [],
    paths,
  }
  let incomplete = false
  const moduleFileResolutions = new Map<ts.StringLiteralLike, boolean>()
  const deadline = performance.now() + 5000
  const host: ts.LanguageServiceHost = {
    getCurrentDirectory: () => root,
    getCompilationSettings: () => options,
    getDefaultLibFileName: () => inVirtualRoot('unavailable.d.ts'),
    getScriptFileNames: () => [...files.keys()],
    getScriptVersion: name => files.get(name)?.revision ?? '',
    getScriptSnapshot: (name) => {
      const item = files.get(name)
      return item ? ts.ScriptSnapshot.fromString(item.text) : undefined
    },
    useCaseSensitiveFileNames: () => true,
    fileExists: name => files.has(name),
    readFile: name => files.get(name)?.text,
    directoryExists: name => directories.has(name.endsWith('/') ? name.slice(0, -1) : name),
    getDirectories: () => [],
    readDirectory: () => [],
    realpath: name => name,
    getCancellationToken: () => ({ isCancellationRequested: () => performance.now() >= deadline }),
    resolveTypeReferenceDirectiveReferences: (references, containingFile, redirected, compilerOptions, sourceFile) => references.map((reference) => {
      const name = typeof reference === 'string' ? reference : reference.fileName
      const mode = ts.getModeForFileReference(reference, sourceFile?.impliedNodeFormat)
      const result = ts.resolveTypeReferenceDirective(name, containingFile, compilerOptions, host, redirected, undefined, mode)
      const found = result.resolvedTypeReferenceDirective
      if (found?.resolvedFileName && files.has(found.resolvedFileName))
        return result
      incomplete = true
      return { resolvedTypeReferenceDirective: undefined }
    }),
    resolveModuleNameLiterals: (specifiers, sourceFile) => specifiers.map((specifier) => {
      const resolvedModule = resolveApprovedModule(specifier.text, sourceFile)
      moduleFileResolutions.set(specifier, !!resolvedModule)
      return { resolvedModule }
    }),
  }

  function matchesAlias(name: string) {
    return aliasKeys.some(key => key.endsWith('/*') ? name.startsWith(key.slice(0, -1)) : key === name)
  }

  function resolveApprovedModule(name: string, sourceFile: string) {
    const allowed = name === '.' || name === '..'
      || name.startsWith('./') || name.startsWith('../') || matchesAlias(name)
    const found = allowed && !name.includes('\\') ? ts.resolveModuleName(name, sourceFile, options, host).resolvedModule : undefined
    return found && files.has(found.resolvedFileName) ? found : undefined
  }

  function isApprovedAmbientDeclaration(declaration: ts.Declaration): declaration is ts.ModuleDeclaration {
    const file = declaration.parent
    return ts.isModuleDeclaration(declaration) && ts.isStringLiteral(declaration.name)
      && ts.isSourceFile(file) && !ts.isExternalModule(file) && files.has(file.fileName)
      && !(file.flags & ts.NodeFlags.JavaScriptFile)
      && (file.isDeclarationFile || !!(ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Ambient))
  }

  function hasApprovedModule(checker: ts.TypeChecker, specifier: ts.StringLiteralLike, hasFile: boolean) {
    const name = specifier.text
    if (!specifier.parent || ts.isExternalModuleNameRelative(name) || name.includes('\\'))
      return hasFile

    const mapped = matchesAlias(name)
    if (mapped && !hasFile)
      return false

    // The checker can choose an ambient symbol without a file resolution.
    const declarations = checker.getSymbolAtLocation(specifier)?.declarations
    // An ambient declaration cannot stand in for an explicit alias.
    if (mapped)
      return !declarations?.some(isApprovedAmbientDeclaration)

    return hasFile || !!declarations?.some(declaration =>
      isApprovedAmbientDeclaration(declaration) && declaration.body && ts.isModuleBlock(declaration.body),
    )
  }

  function hasApprovedSpecifier(checker: ts.TypeChecker, file: ts.SourceFile, specifier: ts.Expression) {
    if (!ts.isStringLiteral(specifier))
      return false
    const hasFile = moduleFileResolutions.get(specifier) ?? !!resolveApprovedModule(specifier.text, file.fileName)
    return hasApprovedModule(checker, specifier, hasFile)
  }

  function approvedBinding(checker: ts.TypeChecker, name: ts.Identifier) {
    const symbol = checker.getSymbolAtLocation(name)
    if (!symbol?.declarations?.length)
      return

    const { declarations } = symbol
    const alias = !!(symbol.flags & ts.SymbolFlags.Alias)
    for (const declaration of declarations) {
      const file = declaration.getSourceFile()
      if (!files.has(file.fileName))
        return
      if (!alias)
        continue
      const imported = ts.findAncestor(declaration, node =>
        ts.isImportDeclaration(node) || ts.isJSDocImportTag(node) || ts.isImportEqualsDeclaration(node))
      if (imported && ts.isImportEqualsDeclaration(imported)) {
        const reference = imported.moduleReference
        if (ts.isExternalModuleReference(reference) && (!reference.expression || !hasApprovedSpecifier(checker, file, reference.expression)))
          return
      }
      else if (imported && !hasApprovedSpecifier(checker, file, imported.moduleSpecifier)) {
        return
      }
    }

    return { alias, declarations }
  }

  function defaultAssignmentQuery(checker: ts.TypeChecker, expression: ts.Expression) {
    let root = expression
    while (ts.isPropertyAccessExpression(root) && !ts.isPropertyAccessChain(root))
      root = root.expression
    const binding = ts.isIdentifier(root) ? approvedBinding(checker, root) : undefined
    if (!binding)
      return

    if (ts.isPropertyAccessExpression(expression))
      return expression.name
    // TypeScript can follow an imported namespace only at the binding declaration.
    const { alias, declarations } = binding
    return alias && declarations.length === 1 ? ts.getNameOfDeclaration(declarations[0]) ?? root : root
  }

  function importEqualsQuery(checker: ts.TypeChecker, file: ts.SourceFile, node: ts.ImportEqualsDeclaration) {
    if (!(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export))
      return

    let root = node.moduleReference
    if (ts.isExternalModuleReference(root)) {
      // An external import assignment in an implementation file is outside this Bundler lookup.
      return file.isDeclarationFile && root.expression && hasApprovedSpecifier(checker, file, root.expression)
        ? node.name
        : undefined
    }

    while (ts.isQualifiedName(root))
      root = root.left
    return approvedBinding(checker, root) ? node.name : undefined
  }

  function aliasDefinitions(service: ts.LanguageService, checker: ts.TypeChecker, file: ts.SourceFile, definition: ts.DefinitionInfo) {
    const span = definition.textSpan
    const end = span.start + span.length
    const matchesSpan = (name: ts.Node) => name.getStart(file) === span.start && name.getWidth(file) === span.length
    const nodes: ts.Node[] = [file]
    let node = nodes.pop()
    while (node) {
      if ((ts.isExportSpecifier(node) || ts.isNamespaceExport(node) || ts.isImportEqualsDeclaration(node)
        || (ts.isExportAssignment(node) && !node.isExportEquals)) && matchesSpan(ts.getNameOfDeclaration(node) ?? node)) {
        let query
        if (ts.isExportSpecifier(node) || ts.isNamespaceExport(node)) {
          const declaration = ts.isExportSpecifier(node) ? node.parent.parent : node.parent
          const specifier = declaration.moduleSpecifier
          if (specifier ? !hasApprovedSpecifier(checker, file, specifier) : ts.isNamespaceExport(node))
            return []
          query = node.name
          if (ts.isNamespaceExport(node) && ts.isStringLiteral(node.name)) {
            // TypeScript does not follow a quoted namespace name. Use the source only for the same symbol.
            const symbol = checker.getSymbolAtLocation(node.name)
            if (!specifier || !symbol || !(symbol.flags & ts.SymbolFlags.Alias))
              return []
            const target = checker.getAliasedSymbol(symbol)
            if (!target.declarations?.length || target !== checker.getSymbolAtLocation(specifier))
              return []
            query = specifier
          }
        }
        else if (ts.isImportEqualsDeclaration(node)) {
          query = importEqualsQuery(checker, file, node)
        }
        else {
          query = defaultAssignmentQuery(checker, node.expression)
        }

        if (!query)
          return []
        // TypeScript can follow the binding at its declaration or on the right side of an assignment.
        const queryFile = query.getSourceFile()
        const resolved = service.getDefinitionAtPosition(queryFile.fileName, query.getStart(queryFile)) ?? []
        return resolved.filter((target) => {
          const failed = 'failedAliasResolution' in target && target.failedAliasResolution === true
          const verified = target.kind !== ts.ScriptElementKind.alias && !target.unverified && !failed
          incomplete ||= !verified
          return verified
        })
      }

      if (ts.isImportDeclaration(node) || ts.isJSDocImportTag(node)) {
        const binding = node.importClause?.namedBindings
        if (binding && ts.isNamespaceImport(binding) && matchesSpan(binding.name))
          return hasApprovedSpecifier(checker, file, node.moduleSpecifier) ? [definition] : []
      }

      // The token tree includes JSDoc. Only visit children that can own the alias span.
      for (const child of node.getChildren(file)) {
        if (child.pos <= span.start && end <= child.end)
          nodes.push(child)
      }
      node = nodes.pop()
    }
    return []
  }

  const stamp = createHash('sha256').update(JSON.stringify({
    compiler: ts.version,
    options,
    files: items.map(item => [item.path, item.revision]),
  })).digest('hex')
  const service = ts.createLanguageService(host)
  try {
    const fileName = inVirtualRoot(source.path)
    const program = service.getProgram()
    const current = program?.getSourceFile(fileName)
    const lines = source.text.split(/\r\n|[\r\n\u2028\u2029]/)
    if (!program || !current || (lines[position.line]?.length ?? 0) <= position.character)
      return navigation('partial', stamp)

    const checker = program.getTypeChecker()
    incomplete ||= [...moduleFileResolutions].some(([specifier, hasFile]) => !hasApprovedModule(checker, specifier, hasFile))

    // Check only the virtual program: a missing path reference may hide definitions.
    incomplete ||= program.getSourceFiles().some(file => file.referencedFiles.some((reference) => {
      const path = ts.resolveTripleslashReference(reference.fileName, file.fileName)
      const present = (name: string) => files.has(name) && !!program.getSourceFile(name)
      if (posix.basename(path).includes('.'))
        return !present(path)
      // TypeScript tries only the first extension group for extensionless path references.
      return !['.ts', '.tsx', '.d.ts', '.js', '.jsx'].some(extension => present(path + extension))
    }))

    const offset = current.getPositionOfLineAndCharacter(position.line, position.character)
    const bound = service.getDefinitionAndBoundSpan(fileName, offset)
    if (!bound || offset < bound.textSpan.start || offset >= bound.textSpan.start + bound.textSpan.length)
      return navigation('partial', stamp)

    const here = locate(source, current, bound.textSpan)
    const definitions = (bound.definitions ?? []).flatMap((definition) => {
      if (definition.kind !== ts.ScriptElementKind.alias)
        return [definition]

      const file = program.getSourceFile(definition.fileName)
      const resolved = file && files.has(file.fileName) ? aliasDefinitions(service, checker, file, definition) : []
      incomplete ||= resolved.length === 0
      return resolved
    })
    const candidates = new Map<string, Location>()
    for (const definition of definitions) {
      const item = files.get(definition.fileName)
      const file = program.getSourceFile(definition.fileName)
      const target = item && file ? locate(item, file, definition.textSpan) : undefined
      if (target)
        candidates.set(JSON.stringify([target.filePath, target.range]), target)
      else
        incomplete = true
    }
    const targets = [...candidates.values()]
    if (targets.length > 1)
      return navigation('ambiguous', stamp, here, targets)
    return navigation(incomplete || !targets.length ? 'partial' : 'resolved', stamp, here, targets)
  }
  finally {
    service.dispose()
  }
}
