import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'

/**
 * Is the cursor in a password field?
 *
 * Nothing may be dictated or pasted into one. Speech aimed at a password box is
 * a password said out loud: recording it puts it on disk, transcribing it sends
 * it to a provider, and saving it writes it into a searchable history. So the
 * question is asked twice — at key-down, before any audio is used, and again
 * immediately before the paste, because focus can move while a request is in
 * flight.
 *
 * Windows answers it through UI Automation, which browsers, Win32, WinForms and
 * WPF all report `IsPassword` to. Reaching that API needs .NET or COM, so it is
 * asked through PowerShell like the elevation probe in `target.ts` — but NOT by
 * spawning one per question. This runs right before the paste, where a spawn
 * would cost hundreds of milliseconds every time.
 *
 * MEASURED: ~340ms to start the helper, then 1–3ms per question. It is started
 * by the first key-down, while the user is still speaking, and exits again once
 * it has been idle for a while.
 */

/**
 * `unknown` is not `clear`. It means the app never said what has focus: it
 * exposes nothing to UI Automation, or it had not finished waking up. Callers
 * type into it anyway — refusing would switch dictation off in every app that
 * does not implement accessibility — but must not treat it as proof.
 */
export type FieldKind = 'password' | 'clear' | 'unknown'

/**
 * `start` waits longer for a vague answer, because it runs while the user is
 * speaking and costs nothing. `paste` is on the clock.
 */
export type FieldCheck = 'start' | 'paste'

const TIMEOUT_MS: Record<FieldCheck, number> = { start: 3000, paste: 1500 }

/** Long enough to stay warm through a working session, short enough to leave. */
const IDLE_MS = 2 * 60_000

/**
 * Reads `<id> <check>` per line, answers `<id> <kind>`.
 *
 * MEASURED: the FIRST question put to a Chromium window answers `Pane`, not
 * password. Chromium builds its accessibility tree only once something asks for
 * it, so a single look misses exactly the case this exists for. A container is
 * therefore treated as "not ready yet" and asked again until it names a real
 * control or the wait runs out.
 *
 * A native `Document` is a real editor (Word, a rich text box) and not a page
 * that is still loading, so those are taken at their word.
 *
 * Some apps only ever answer with a container. `$settled` remembers the ones
 * that already used up a full wait, so the check before the paste does not make
 * every dictation into them slower.
 *
 * MEASURED: classic Win32 and WinForms text boxes answer `Pane` with no password
 * flag until the client-side providers are registered. A .NET program gets that
 * for free; PowerShell does not. It goes through reflection because the method
 * looks up its calling assembly, and a direct call from PowerShell has none, so
 * it throws. If it ever fails, browsers and modern apps are still covered.
 *
 * ReadLine returns null when our end of the pipe closes, so the helper cannot
 * outlive the app even if the app is killed.
 */
export const HELPER_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
try {
  Add-Type -AssemblyName UIAutomationClientsideProviders
  $table = [UIAutomationClientsideProviders.UIAutomationClientSideProviders]::ClientSideProviderDescriptionTable
  [void][System.Windows.Automation.ClientSettings].GetMethod('RegisterClientSideProviders').Invoke($null, @(,$table))
} catch { }
$containers = 'ControlType.Pane', 'ControlType.Window', 'ControlType.Document'
$native = 'Win32', 'WinForm', 'WPF', 'XAML'
$settled = @{}
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $id, $check = $line.Split(' ')
  $clock = [Diagnostics.Stopwatch]::StartNew()
  while ($true) {
    $kind = 'unknown'
    $owner = 0
    try {
      $focus = [System.Windows.Automation.AutomationElement]::FocusedElement.Current
      if ($focus.IsPassword) { $kind = 'password'; break }
      $owner = $focus.ProcessId
      $type = $focus.ControlType.ProgrammaticName
      $editor = $type -eq 'ControlType.Document' -and $native -contains $focus.FrameworkId
      if ($editor -or $containers -notcontains $type) { $kind = 'clear'; break }
    } catch { }
    $wait = 1000
    if ($check -eq 'paste') { if ($settled[$owner]) { $wait = 0 } else { $wait = 300 } }
    if ($clock.ElapsedMilliseconds -ge $wait) { $settled[$owner] = $true; break }
    Start-Sleep -Milliseconds 40
  }
  [Console]::Out.WriteLine($id + ' ' + $kind)
}
`.trim()

interface Helper {
  child: ChildProcessWithoutNullStreams
  pending: Map<number, (kind: FieldKind) => void>
}

let helper: Helper | null = null
let idle: NodeJS.Timeout | null = null
let nextId = 0

function startHelper(): Helper {
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', HELPER_SCRIPT],
    { windowsHide: true },
  )
  const started: Helper = { child, pending: new Map() }

  createInterface({ input: child.stdout }).on('line', (line) => {
    const [id, kind] = line.trim().split(' ')
    started.pending.get(Number(id))?.(kind === 'password' || kind === 'clear' ? kind : 'unknown')
  })

  // A dead helper answers everything it still owes. A promise left hanging here
  // would leave the widget spinning, which is worse than not knowing.
  const lost = (): void => {
    if (helper === started) helper = null
    for (const answer of [...started.pending.values()]) answer('unknown')
  }
  child.on('error', lost)
  child.on('exit', lost)
  // Writing to a helper that has just died raises EPIPE on the stream itself.
  child.stdin.on('error', lost)
  child.stderr.resume()

  return started
}

/** Never rejects. Any failure is `unknown`. */
export function checkFocusedField(check: FieldCheck): Promise<FieldKind> {
  const active = (helper ??= startHelper())
  const id = ++nextId

  if (idle) clearTimeout(idle)
  idle = setTimeout(stopPasswordCheck, IDLE_MS)

  return new Promise((resolve) => {
    const answer = (kind: FieldKind): void => {
      clearTimeout(timer)
      active.pending.delete(id)
      resolve(kind)
    }
    // A hung target app can block UI Automation for many seconds. Questions
    // queue behind it, so the helper is replaced rather than waited out.
    const timer = setTimeout(() => {
      if (helper === active) helper = null
      active.child.kill()
      answer('unknown')
    }, TIMEOUT_MS[check])

    active.pending.set(id, answer)
    active.child.stdin.write(`${id} ${check}\n`)
  })
}

export function stopPasswordCheck(): void {
  if (idle) clearTimeout(idle)
  idle = null
  helper?.child.kill()
  helper = null
}
