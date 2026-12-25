import { desc, eq, sql } from 'drizzle-orm'
import { getDb, schema } from '../../db/client.js'
import { createDictation } from '../../db/dictations.js'
import { IPC_EVENT } from '../../shared/ipc-channels.js'
import {
  MIN_CLIP_MS,
  MIN_CLIP_PEAK,
  type ClipPayload,
  type WidgetState,
} from '../../shared/types.js'
import { getSpeechProvider } from '../../services/speech/index.js'
import { SpeechError } from '../../services/speech/types.js'
import {
  applyDictionary,
  buildVocabularyHint,
  stripVocabularyHint,
  type DictionaryRule,
} from '../../services/enhance/dictionary.js'
import { enhanceText, type EnhanceResult } from '../../services/enhance/index.js'
import { writeRecording, type WrittenRecording } from '../audio/store.js'
import { broadcastDictationsChanged } from '../broadcast.js'
import { insertText, pressEnter } from '../insert/clipboard.js'
import { parsePressEnter } from '../insert/commands.js'
import { checkFocusedField, type FieldKind } from '../insert/password-field.js'
import { captureTarget, type InsertTarget } from '../insert/target.js'
import { getApiKey } from '../secrets.js'
import { readSettings } from '../settings.js'
import { hideWidget, sendToWidget, showWidget } from '../windows/widget-window.js'

/**
 * The capture loop (§13 Phase 2). Key-down to inserted text.
 *
 * One session at a time. Every exit path — success, guard rejection, network
 * failure, cancellation — must land the widget on a terminal state and then
 * hide it, or the user is left with a floating spinner that never resolves.
 */

type Phase = 'idle' | 'recording' | 'awaiting-clip' | 'working'

/** §11 — Success auto-dismisses at ~800ms. Errors linger longer to be read. */
const DISMISS_MS: Record<string, number> = {
  success: 800,
  cancelled: 400,
  'no-speech': 1600,
  offline: 2400,
  'rate-limited': 2400,
  blocked: 3200,
  password: 2400,
  error: 3200,
}

class DictationSession {
  #phase: Phase = 'idle'
  #target: InsertTarget | null = null
  /** What the cursor was in at key-down. */
  #field: Promise<FieldKind> = Promise.resolve('unknown')
  #abort: AbortController | null = null
  #dismissTimer: NodeJS.Timeout | null = null
  #clip: ((payload: ClipPayload | null) => void) | null = null
  /** Bumped on every begin and cancel, so late async work can tell it is stale. */
  #gen = 0
  #beginning: Promise<void> = Promise.resolve()

  get busy(): boolean {
    return this.#phase !== 'idle'
  }

  /* -------------------------------------------------------- key down ---- */

  async begin(): Promise<void> {
    if (this.busy) return
    this.#phase = 'recording'
    this.#gen += 1
    this.#clearDismiss()

    const gen = this.#gen
    this.#field = checkFocusedField('start')
    // Refuse as soon as the answer is in, normally while the key is still held,
    // so nobody speaks a whole password at a widget that looks like it is
    // listening. `#process` waits for the same answer before using the audio.
    void this.#field.then((field) => {
      if (field === 'password' && gen === this.#gen && this.busy) this.#discard('password')
    })

    this.#beginning = this.#openMic(gen)
    await this.#beginning
  }

  async #openMic(gen: number): Promise<void> {
    const deviceId = readSettings().microphoneId ?? ''

    // §11 — Listening appears immediately, before the mic is ready. The widget
    // is the feedback that the key registered. Start capture in parallel with
    // target resolution — external mics can take hundreds of ms on
    // getUserMedia, and that delay must not eat the first syllable.
    this.#state('listening')
    showWidget()
    sendToWidget(IPC_EVENT.widgetCommand, { type: 'start', deviceId })

    // §6.2 — the widget is focusable:false, so showing it does not steal the
    // insert target. Capture in parallel rather than blocking on it first.
    const target = await captureTarget()
    if (gen !== this.#gen) return
    this.#target = target
  }

  /* ---------------------------------------------------------- key up ---- */

  async finish(): Promise<void> {
    if (this.#phase !== 'recording') return

    // A quick tap can release before `start` was ever sent. Without this the
    // widget receives `stop` first and returns an empty clip while its
    // recorder is still spinning up.
    await this.#beginning

    if (this.#phase !== 'recording') return
    this.#phase = 'awaiting-clip'
    this.#state('processing')

    const clip = await this.#requestClip()
    if (this.#phase !== 'awaiting-clip') return // cancelled while waiting
    if (!clip) {
      this.#settle('error', 'Microphone failed.')
      return
    }

    this.#phase = 'working'
    await this.#process(clip)
  }

  /* ------------------------------------------------------------- esc ---- */

  cancel(): void {
    if (!this.busy) return
    // §11 — Cancelled fades out and inserts nothing. It is not an error.
    this.#discard('cancelled')
  }

  /** Stop at whatever stage this is and throw the audio away. */
  #discard(state: 'cancelled' | 'password'): void {
    // Invalidates any in-flight #openMic, so a cancelled tap cannot start
    // recording after the fact.
    this.#gen += 1

    this.#abort?.abort()
    this.#abort = null
    sendToWidget(IPC_EVENT.widgetCommand, { type: 'cancel' })
    this.#clip?.(null)
    this.#clip = null

    this.#settle(state)
  }

  /** Called by the IPC handler when the widget returns its buffer. */
  receiveClip(payload: ClipPayload): void {
    this.#clip?.(payload)
    this.#clip = null
  }

  /** Called when getUserMedia rejects — no device, or permission denied. */
  micError(message: string): void {
    this.#clip?.(null)
    this.#clip = null
    if (this.busy) this.#settle('error', message)
  }

  /* ----------------------------------------------------------- inner ---- */

  #requestClip(): Promise<ClipPayload | null> {
    return new Promise((resolve) => {
      this.#clip = resolve
      sendToWidget(IPC_EVENT.widgetCommand, { type: 'stop' })

      // The widget renderer could be gone or wedged. Never hang forever.
      setTimeout(() => {
        if (this.#clip === resolve) {
          this.#clip = null
          resolve(null)
        }
      }, 5000)
    })
  }

  async #process(clip: ClipPayload): Promise<void> {
    const { meta } = clip

    // §6.6 — Whisper hallucinates on silence. An accidental shortcut tap with
    // no speech produces phantom text like "Thank you", so both guards run
    // before anything is uploaded.
    if (meta.durationMs < MIN_CLIP_MS || meta.peak < MIN_CLIP_PEAK) {
      this.#settle('no-speech')
      return
    }

    // Before the audio goes anywhere. The refusal in `begin` normally lands
    // first; this covers a clip that finished before the answer did.
    const startedIn = await this.#field
    if (this.#phase !== 'working') return
    if (startedIn === 'password') {
      this.#discard('password')
      return
    }

    const settings = readSettings()
    const rules = readDictionary()

    this.#abort = new AbortController()

    let rawText: string
    let providerId: string
    try {
      const provider = getSpeechProvider(settings.speechProvider ?? 'groq', getApiKey())
      // Only built for a provider that actually consumes it. The local engine
      // ignores the hint and biases its decoder instead (Phase 4), so handing
      // it one would mean stripping a leak that could never have happened.
      const hint = provider.acceptsVocabularyHint ? buildVocabularyHint(rules) : undefined
      const result = await provider.transcribe(Buffer.from(clip.bytes), {
        language: settings.language ?? 'en',
        ...(hint ? { vocabularyHint: hint } : {}),
        signal: this.#abort.signal,
      })
      // §6.5 — the hint can come back inside the transcript. Cut it before
      // anything else sees the text, including `rawText`: the leak is our
      // sentence echoed back, not something the user said, so storing it as
      // the "source of truth" would pollute their history and their search.
      const cleaned = stripVocabularyHint(result.text, hint)
      if (cleaned.stripped > 0) {
        console.warn(`[speech] vocabulary hint leaked into the transcript (${cleaned.stripped} words); removed`)
      }

      rawText = cleaned.text
      providerId = result.providerId
    } catch (err) {
      this.#failed(err)
      return
    } finally {
      this.#abort = null
    }

    if (this.#phase !== 'working') return // cancelled during the round trip

    if (!rawText.trim()) {
      this.#settle('no-speech')
      return
    }

    // §4 — grammar cleanup. Off unless the user turned it on in Experimental,
    // and skipped without a key: this is a Groq round trip no matter which
    // engine produced the transcript, so a Moonshine user who enables it is
    // choosing to give up the offline guarantee for this step.
    //
    // It cannot fail the dictation. `enhanceText` returns the raw transcript
    // on a dropped word, a dead network, a 429 or a refusal — the text already
    // exists and a cleanup step never gets to destroy it.
    let enhancement: EnhanceResult = {
      text: rawText,
      enhanced: false,
      fixes: 0,
      dropped: [],
      durationMs: 0,
    }
    const enhanceKey = getApiKey()
    if (settings.enhanceEnabled === 'true' && enhanceKey) {
      // A fresh controller so Esc reaches the cleanup call too. Without it the
      // widget would keep spinning through a round trip the user cancelled.
      this.#abort = new AbortController()
      try {
        enhancement = await enhanceText(rawText, enhanceKey, this.#abort.signal)
      } finally {
        this.#abort = null
      }
      if (this.#phase !== 'working') return // cancelled during the cleanup
    }

    // §9 — the dictionary runs AFTER the LLM, never before. Reversed, the LLM
    // "corrects" the dictionary's corrections back into errors.
    const replaced = applyDictionary(enhancement.text, rules)
    bumpHitCounts(replaced.hitIds)

    // Last transform before the text leaves, and deliberately so: the command
    // has to be matched against the words that are actually about to be typed,
    // after the dictionary has had its say. Off unless the user turned it on
    // in Experimental.
    //
    // `command.text` is what gets inserted and stored as finalText, so a fired
    // command is visible as the difference between raw and final in history —
    // rawText still has "press enter" in it, because it was said.
    const command = parsePressEnter(replaced.text, settings.pressEnterCommand === 'true')

    // §6.4 — a non-elevated process cannot send input to an elevated window.
    // Detect it and say so, rather than appearing to succeed.
    const blocked = this.#target ? await this.#target.elevated : false
    // Asked again, and asked last: a transcription takes a second or two, which
    // is long enough to tab from a username into the password under it.
    const landingIn = await checkFocusedField('paste')
    if (this.#phase !== 'working') return // cancelled while the probes finished

    // Only a `clear` start proves these words were not meant for this field.
    // Without that proof they may BE the password, so they are not saved either.
    if (landingIn === 'password' && startedIn !== 'clear') {
      this.#discard('password')
      return
    }

    // §8 — the file is written HERE, past every guard that can still decide no
    // row gets created. Everything below this line persists on every one of its
    // exits, so there is no path where a clip is kept for a session that
    // produced nothing: cancelled, too short, too quiet and spoken into a
    // password field all returned above.
    //
    // File before row (§6.8). A stray file is swept on the next start; a row
    // pointing at nothing is a Play button that is permanently broken.
    const recording = keepRecording(settings, clip)

    // Bound once rather than repeated at each of the exits below. They
    // all persist exactly the same row, and three copies of a seven-argument
    // call is how one of them quietly ends up different from the others.
    const save = (): void =>
      persist({
        rawText,
        finalText: command.text,
        durationMs: meta.durationMs,
        providerId,
        enhancement,
        dictionaryFixes: replaced.fixes,
        recording,
      })

    if (blocked) {
      save()
      this.#settle('blocked')
      return
    }

    if (landingIn === 'password') {
      save()
      this.#settle(
        'password',
        'The cursor had moved to a password field, so nothing was typed. Your transcript is saved in Dictation, where you can copy it.',
      )
      return
    }

    this.#state('inserting')
    try {
      // Empty when the whole utterance was the command — insertText returns
      // early on that, so nothing is pasted and only the key is sent.
      await insertText(command.text, Number(settings.typingDelayMs))
      if (command.pressEnter) await pressEnter()
    } catch (err) {
      save()
      this.#settle('error', err instanceof Error ? err.message : 'Could not insert the text.')
      return
    }

    save()
    this.#settle('success')
  }

  #failed(err: unknown): void {
    if (!(err instanceof SpeechError)) {
      this.#settle('error', err instanceof Error ? err.message : 'Transcription failed.')
      return
    }

    switch (err.kind) {
      case 'cancelled':
        this.#settle('cancelled')
        return
      case 'offline':
        this.#settle('offline')
        return
      case 'rate-limited':
        this.#settle('rate-limited')
        return
      case 'no-key':
        this.#settle('error', 'Add your Groq API key in Settings.')
        return
      case 'no-model':
        // The widget ignores mouse events, so this cannot be a link. The copy
        // has to carry the whole instruction on its own (§12).
        this.#settle('error', 'Download the local model in Settings.')
        return
      case 'unauthorized':
        this.#settle('error', 'Groq rejected the API key.')
        return
      default:
        this.#settle('error', err.message)
    }
  }

  #state(state: WidgetState, message?: string): void {
    sendToWidget(IPC_EVENT.widgetState, { state, source: 'dictation', ...(message === undefined ? {} : { message }) })
  }

  /** Terminal state: show it, then hide the widget and return to idle. */
  #settle(state: WidgetState, message?: string): void {
    this.#state(state, message)
    this.#phase = 'idle'
    this.#target = null

    this.#clearDismiss()
    this.#dismissTimer = setTimeout(() => {
      this.#dismissTimer = null
      hideWidget()
    }, DISMISS_MS[state] ?? 1600)
  }

  #clearDismiss(): void {
    if (this.#dismissTimer) clearTimeout(this.#dismissTimer)
    this.#dismissTimer = null
  }
}

/* ------------------------------------------------------------ helpers ---- */

function readDictionary(): DictionaryRule[] {
  return getDb()
    .select({ id: schema.dictionary.id, from: schema.dictionary.from, to: schema.dictionary.to })
    .from(schema.dictionary)
    .orderBy(desc(schema.dictionary.hitCount))
    .all()
}

function bumpHitCounts(ids: number[]): void {
  if (ids.length === 0) return
  getDb().transaction((tx) => {
    for (const id of ids) {
      // Incremented in SQL rather than read-modify-write, so the count cannot
      // be lost to a concurrent dictation.
      tx.update(schema.dictionary)
        .set({ hitCount: sql`${schema.dictionary.hitCount} + 1` })
        .where(eq(schema.dictionary.id, id))
        .run()
    }
  })
}

/**
 * Write the clip to disk, or null if recordings are off or the write failed.
 *
 * §8 — the EXACT bytes that were sent to the provider, never re-encoded. The
 * reason to keep a recording is to hear what actually happened when a
 * transcript is wrong, and a re-encode destroys that evidence.
 *
 * A failure here is not a dictation failure. The user has their text; a full
 * disk should not turn that into an error state.
 */
function keepRecording(
  settings: ReturnType<typeof readSettings>,
  clip: ClipPayload,
): WrittenRecording | null {
  if (settings.keepRecordings !== 'true') return null
  try {
    // Passed straight through, not copied into a new view: these are the exact
    // bytes handed to the provider, and §8 wants that identity preserved.
    return writeRecording(clip.bytes)
  } catch (err) {
    console.warn('[audio] could not write the recording:', err)
    return null
  }
}

function persist(row: {
  rawText: string
  finalText: string
  durationMs: number
  providerId: string
  enhancement: EnhanceResult
  dictionaryFixes: number
  recording: WrittenRecording | null
}): void {
  const { rawText, finalText, durationMs, providerId, enhancement, recording } = row
  try {
    createDictation({
      rawText,
      finalText,
      durationMs,
      providerId,
      // §4 — `rawText` stays the source of truth either way. `enhanced` marks
      // the rows where the cleanup was actually ACCEPTED, so a pass that got
      // rejected for dropping a word is indistinguishable from the feature
      // being off — which is exactly what it amounts to.
      enhanced: enhancement.enhanced,
      // §8 — word-level Levenshtein across the cleanup step. Zero when
      // enhancement is off, and zero when its output was rejected.
      grammarFixes: enhancement.fixes,
      dictionaryFixes: row.dictionaryFixes,
      audioFile: recording?.file ?? null,
      audioBytes: recording?.bytes ?? null,
      audioMime: recording?.mime ?? null,
    })
    broadcastDictationsChanged()
  } catch {
    // A failed write must not swallow text the user already has inserted.
    // The orphaned file this leaves behind is collected by the startup sweep.
  }
}

export const session = new DictationSession()
