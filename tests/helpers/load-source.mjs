import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

const root = fileURLToPath(new URL('../../', import.meta.url))

// Exercise the production TS without loading Electron/native input modules
// or opening the user's microphone. Every import has to be supplied by the
// test, so nothing real can be reached by accident.
export function loadSource(relative, globals = {}, modules = {}) {
  const source = readFileSync(path.join(root, relative), 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  })
  const exports = {}
  const context = vm.createContext({
    exports, console, __dirname: path.dirname(path.join(root, relative)),
    process: { env: {} },
    require(name) {
      if (!(name in modules)) throw new Error(`Unexpected import: ${name}`)
      return modules[name]
    },
    ...globals,
  })
  vm.runInContext(outputText, context, { filename: relative })
  return exports
}
