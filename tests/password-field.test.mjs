import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { loadSource } from './helpers/load-source.mjs'

const channels = loadSource('src/shared/ipc-channels.ts')
const types = loadSource('src/shared/types.ts', {}, { './ipc-channels.js': channels })
const timers = { setTimeout, clearTimeout }
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

/* ------------------------------------------------------ helper process ---- */

function fieldHarness() {
  const children = []
  const fakeSpawn = () => {
    const child = new EventEmitter()
    child.stdin = new PassThrough()
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.asked = []
    child.killed = false
    child.stdin.on('data', (data) => child.asked.push(...String(data).trim().split('\n')))
    child.kill = () => { child.killed = true; child.emit('exit', null) }
    children.push(child)
    return child
  }
  // Timeouts are shortened so a hung target app can be tested in milliseconds.
  const fast = { clearTimeout, setTimeout: (fn, ms) => setTimeout(fn, ms > 60_000 ? 5_000 : ms / 50).unref() }
  const api = loadSource('src/main/insert/password-field.ts', fast, {
    'node:child_process': { spawn: fakeSpawn },
    'node:readline': { createInterface },
  })
  return { api, children }
}

test('one helper answers every question, matched by id even out of order', async () => {
  const { api, children } = fieldHarness()
  const first = api.checkFocusedField('start')
  const second = api.checkFocusedField('paste')
  await tick()
  assert.equal(children.length, 1)
  assert.deepEqual(children[0].asked, ['1 start', '2 paste'])
  children[0].stdout.write('2 password\r\n1 clear\r\n')
  assert.equal(await second, 'password')
  assert.equal(await first, 'clear')
  api.stopPasswordCheck()
})

test('a hung helper is replaced, and nothing is left waiting', async () => {
  const { api, children } = fieldHarness()
  assert.equal(await api.checkFocusedField('paste'), 'unknown')
  assert.equal(children[0].killed, true)
  const next = api.checkFocusedField('paste')
  await tick()
  assert.equal(children.length, 2)
  children[1].stdout.write('2 password\n')
  assert.equal(await next, 'password')
  api.stopPasswordCheck()
})

test('a helper that dies or cannot start answers unknown instead of throwing', async () => {
  const { api, children } = fieldHarness()
  const waiting = api.checkFocusedField('start')
  children[0].emit('error', new Error('powershell.exe not found'))
  assert.equal(await waiting, 'unknown')
  const piped = api.checkFocusedField('start')
  children[1].stdin.emit('error', new Error('EPIPE'))
  assert.equal(await piped, 'unknown')
  api.stopPasswordCheck()
})

/**
 * Runs the real script in real PowerShell, with only the "what has focus?" call
 * swapped for a scripted list. Asking about the live desktop would test whatever
 * window happens to be in front.
 */
async function runScript(answers, questions) {
  const { HELPER_SCRIPT } = loadSource('src/main/insert/password-field.ts', timers, {
    'node:child_process': {}, 'node:readline': {},
  })
  const call = '[System.Windows.Automation.AutomationElement]::FocusedElement.Current'
  assert.equal(HELPER_SCRIPT.split(call).length, 2)
  const row = ([type, IsPassword = false, FrameworkId = 'Chrome', ProcessId = 7]) =>
    type === 'throw'
      ? `'throw'`
      : `@{ ControlType = @{ ProgrammaticName = 'ControlType.${type}' }; IsPassword = $${IsPassword}; FrameworkId = '${FrameworkId}'; ProcessId = ${ProcessId} }`
  const fake = `
$script:asked = 0
$script:list = @(${answers.map(row).join(', ')})
function Get-Fake {
  $item = $script:list[[Math]::Min($script:asked, $script:list.Count - 1)]
  $script:asked++
  if ($item -is [string]) { throw 'not ready' }
  $item
}
`
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', fake + HELPER_SCRIPT.replace(call, '(Get-Fake)')], { windowsHide: true })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const results = []
  for (const [index, check] of questions.entries()) {
    const began = Date.now()
    child.stdin.write(`${index} ${check}\n`)
    const { value } = await lines.next()
    results.push({ kind: value.trim().split(' ')[1], ms: Date.now() - began })
  }
  const exited = new Promise((resolve) => child.on('exit', resolve))
  child.stdin.end()
  await exited // closing our end of the pipe has to be enough to end it
  return results
}

const windowsOnly = { skip: process.platform !== 'win32' }

test('a browser that is still waking up is asked again until it names the password field', windowsOnly, async () => {
  const [first] = await runScript([['throw'], ['Pane'], ['Document'], ['Edit', true]], ['start'])
  assert.equal(first.kind, 'password')
})

test('ordinary fields and native editors are clear at once', windowsOnly, async () => {
  const [, edit, word] = await runScript([['Edit'], ['Edit'], ['Document', false, 'Win32']], ['start', 'paste', 'paste'])
  assert.equal(edit.kind, 'clear')
  assert.equal(word.kind, 'clear')
  assert.ok(word.ms < 200, `took ${word.ms}ms`)
})

test('an app that never names a control costs one wait, not one per paste', windowsOnly, async () => {
  const [start, paste] = await runScript([['Pane']], ['start', 'paste'])
  assert.equal(start.kind, 'unknown')
  assert.equal(paste.kind, 'unknown')
  assert.ok(paste.ms < 200, `took ${paste.ms}ms`)
})

/* ----------------------------------------------------------- dictation ---- */

function dictationHarness({ start = 'clear', paste = 'clear' }) {
  const log = { states: [], commands: [], pasted: [], saved: [], files: 0, sent: 0, enter: 0 }
  let session
  const { session: created } = loadSource('src/main/dictation/session.ts', { ...timers, Buffer, AbortController }, {
    'drizzle-orm': { desc() {}, eq() {}, sql() {} },
    '../../db/client.js': {
      schema: { dictionary: {} },
      getDb: () => ({ select: () => ({ from: () => ({ orderBy: () => ({ all: () => [] }) }) }) }),
    },
    '../../db/dictations.js': { createDictation: (row) => log.saved.push(row) },
    '../../shared/ipc-channels.js': channels,
    '../../shared/types.js': types,
    '../../services/speech/index.js': {
      getSpeechProvider: () => ({ transcribe: async () => { log.sent += 1; return { text: 'hunter two', providerId: 'fake' } } }),
    },
    '../../services/speech/types.js': { SpeechError: class extends Error {} },
    '../../services/enhance/dictionary.js': {
      applyDictionary: (text) => ({ text, fixes: 0, hitIds: [] }),
      buildVocabularyHint() {}, stripVocabularyHint: (text) => ({ text, stripped: 0 }),
    },
    '../../services/enhance/index.js': {},
    '../audio/store.js': { writeRecording: () => { log.files += 1; return { file: 'a.wav', bytes: 1, mime: 'audio/wav' } } },
    '../broadcast.js': { broadcastDictationsChanged() {} },
    '../insert/clipboard.js': { insertText: async (text) => log.pasted.push(text), pressEnter: async () => { log.enter += 1 } },
    '../insert/commands.js': { parsePressEnter: (text) => ({ text, pressEnter: true }) },
    '../insert/password-field.js': { checkFocusedField: async (check) => (check === 'start' ? await start : paste) },
    '../insert/target.js': { captureTarget: async () => ({ elevated: Promise.resolve(false) }) },
    '../secrets.js': { getApiKey: () => 'key' },
    '../settings.js': { readSettings: () => ({ keepRecordings: 'true' }) },
    '../windows/widget-window.js': {
      hideWidget() {}, showWidget() {},
      sendToWidget(channel, payload) {
        if (channel === channels.IPC_EVENT.widgetState) { log.states.push(payload); return }
        log.commands.push(payload.type)
        if (payload.type === 'stop') {
          queueMicrotask(() => session.receiveClip({ bytes: new Uint8Array(4), meta: { durationMs: 2000, peak: 0.5 } }))
        }
      },
    },
  })
  session = created
  return { session, log }
}

const nothingLeft = (log) => {
  assert.equal(log.pasted.length, 0)
  assert.equal(log.enter, 0)
  assert.equal(log.saved.length, 0)
  assert.equal(log.files, 0)
}

test('dictating in a password field stops recording and leaves nothing behind', async () => {
  const { session, log } = dictationHarness({ start: 'password' })
  await session.begin()
  await session.finish()
  assert.deepEqual(log.commands, ['start', 'cancel'])
  assert.equal(log.states.at(-1).state, 'password')
  assert.equal(log.sent, 0)
  assert.equal(session.busy, false)
  nothingLeft(log)
})

test('audio waits for the password answer before it is sent anywhere', async () => {
  let answer
  const { session, log } = dictationHarness({ start: new Promise((resolve) => { answer = resolve }) })
  await session.begin()
  const finishing = session.finish()
  await tick(20)
  assert.equal(log.sent, 0)
  answer('password')
  await finishing
  assert.equal(log.sent, 0)
  assert.equal(log.states.filter((entry) => entry.state === 'password').length, 1)
  nothingLeft(log)
})

test('moving into a password field mid-transcription types nothing but keeps the transcript', async () => {
  const { session, log } = dictationHarness({ start: 'clear', paste: 'password' })
  await session.begin()
  await session.finish()
  assert.equal(log.pasted.length, 0)
  assert.equal(log.enter, 0)
  assert.equal(log.saved.length, 1)
  assert.equal(log.states.at(-1).state, 'password')
  assert.match(log.states.at(-1).message, /saved in Dictation/)
})

test('a password field recognised only at the paste is not saved, because the words may be the password', async () => {
  const { session, log } = dictationHarness({ start: 'unknown', paste: 'password' })
  await session.begin()
  await session.finish()
  assert.equal(log.states.at(-1).state, 'password')
  nothingLeft(log)
})

test('ordinary fields, and apps that report nothing, still get their text', async () => {
  for (const kind of ['clear', 'unknown']) {
    const { session, log } = dictationHarness({ start: kind, paste: kind })
    await session.begin()
    await session.finish()
    assert.deepEqual(log.pasted, ['hunter two'])
    assert.equal(log.saved.length, 1)
    assert.equal(log.states.at(-1).state, 'success')
  }
})

/* ----------------------------------------------------------- transform ---- */

const ORIGINAL = 'my rough draft'

function transformHarness({ start = 'clear', paste = () => 'clear', selected = false, pasteFails = false }) {
  const log = { states: [], keys: [], pasted: [] }
  const board = { text: 'what the user had copied' }
  const field = { text: ORIGINAL }
  const { transformSession } = loadSource('src/main/transform/session.ts', { ...timers, AbortController }, {
    electron: { clipboard: { readText: () => board.text, writeText: (text) => { board.text = text } } },
    'node:crypto': { randomUUID },
    '../../db/transforms.js': { bumpTransform() {}, getTransform: () => ({ id: 1, name: 'Enhance', rule: 'r', enabled: true }) },
    '../../shared/ipc-channels.js': channels,
    '../../shared/types.js': types,
    '../../services/transform/index.js': {
      TransformError: class extends Error { constructor(kind, message) { super(message); this.kind = kind } },
      getTransformProvider: () => ({ transform: async () => 'REWRITTEN' }),
      transformReadiness: () => null,
    },
    '../broadcast.js': { broadcastTransformsChanged() {} },
    '../insert/clipboard.js': {
      clampRestoreDelay: () => 5,
      settle: tick,
      snapshotClipboard: () => ({ text: board.text, image: null }),
      restoreClipboard: (previous, wrote) => { if (board.text === wrote) board.text = previous.text },
      sendCopy: async () => { log.keys.push('copy'); if (selected) board.text = field.text },
      sendSelectAll: async () => { log.keys.push('select-all') },
      sendCut: async () => { log.keys.push('cut'); board.text = field.text; field.text = '' },
      pasteText: async (text) => {
        if (pasteFails) throw new Error('Input was refused.')
        board.text = text; field.text = text; log.pasted.push(text)
      },
    },
    '../insert/password-field.js': { checkFocusedField: async (check) => (check === 'start' ? start : paste(transformSession)) },
    '../insert/target.js': { captureTarget: async () => ({ elevated: Promise.resolve(false) }) },
    '../secrets.js': { getSecret: () => 'key' },
    '../settings.js': { readSettings: () => ({ transformProvider: 'groq' }) },
    '../windows/widget-window.js': {
      hideWidget() {}, showWidget() {}, sendToWidget: (_channel, payload) => log.states.push(payload),
    },
  })
  const run = async () => { transformSession.arm(1); await transformSession.run(1); await tick(20) }
  return { run, log, board, field, session: transformSession }
}

test('a transform in a password field sends no keys at all', async () => {
  const { run, log, board, field } = transformHarness({ start: 'password' })
  await run()
  assert.deepEqual(log.keys, [])
  assert.equal(log.pasted.length, 0)
  assert.equal(field.text, ORIGINAL)
  assert.equal(board.text, 'what the user had copied')
  assert.equal(log.states.at(-1).state, 'password')
})

test('moving into a password field mid-transform pastes nothing and leaves the original on the clipboard', async () => {
  const { run, log, board, session } = transformHarness({ paste: () => 'password' })
  await run()
  assert.equal(log.pasted.length, 0)
  assert.equal(board.text, ORIGINAL)
  assert.equal(log.states.at(-1).state, 'password')
  assert.match(log.states.at(-1).message, /original text is on the clipboard/)
  assert.equal(session.busy, false)
})

test('a transformed selection was never removed, so the clipboard goes back to normal', async () => {
  const { run, log, board, field } = transformHarness({ paste: () => 'password', selected: true })
  await run()
  assert.equal(log.pasted.length, 0)
  assert.equal(field.text, ORIGINAL)
  assert.equal(board.text, 'what the user had copied')
  assert.equal(log.states.at(-1).state, 'password')
})

test('Esc during the last check keeps the result out and puts the original back', async () => {
  let checks = 0
  const { run, log, field, board } = transformHarness({
    paste: (session) => { if (checks++ === 0) session.cancel(); return 'clear' },
  })
  await run()
  assert.deepEqual(log.pasted, [ORIGINAL])
  assert.equal(field.text, ORIGINAL)
  assert.equal(board.text, 'what the user had copied')
  assert.equal(log.states.at(-1).state, 'cancelled')
})

test('original text that cannot be put back is left on the clipboard', async () => {
  const { run, log, board } = transformHarness({ pasteFails: true })
  await run()
  assert.equal(board.text, ORIGINAL)
  assert.match(log.states.at(-1).message, /original text is on the clipboard/)
})

test('an ordinary transform still pastes its result and restores the clipboard', async () => {
  const { run, log, board, field } = transformHarness({})
  await run()
  assert.equal(field.text, 'REWRITTEN')
  assert.equal(board.text, 'what the user had copied')
  assert.equal(log.states.at(-1).state, 'transformed')
})

/* -------------------------------------------------------------- issues ---- */

test('a refusal is explained in Recent issues without claiming anything was saved', () => {
  const issues = loadSource('src/main/session-issues.ts')
  const [issue] = issues.recordSessionIssue({ state: 'password', source: 'dictation' })
  assert.match(issue.message, /nothing was typed or saved/)
})
