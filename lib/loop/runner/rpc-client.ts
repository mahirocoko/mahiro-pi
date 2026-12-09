import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { sliceUtf8BytesTail } from '../../fast/budget.ts'
import { sliceLoopUtf8 } from '../signature.ts'
import type { ILoopModelBlock } from '../types.ts'
import { signalRunnerProcess } from './checks.ts'

const MAX_DIAGNOSTIC_BYTES = 16 * 1024
const MAX_ASSISTANT_BYTES = 128 * 1024
const MAX_RPC_LINE_BYTES = 4 * 1024 * 1024
const CLEAN_CLOSE_GRACE_MS = 3000
const ABORT_CLOSE_GRACE_MS = 750
const TERM_GRACE_MS = 1500
const passiveMethods = new Set(['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'])

export function parseWriterBlockSignal(text: string): ILoopModelBlock | undefined {
  let last: string | undefined
  for (const match of text.matchAll(/```mahiro-loop-block\s*([\s\S]*?)```/g)) last = match[1]
  if (last === undefined) return undefined
  try {
    const value = object(JSON.parse(last))
    const reason = value?.reason
    const summary = string(value?.summary).trim()
    if (summary && (reason === 'human_gate' || reason === 'blocked' || reason === 'out_of_scope')) {
      return { reason, summary: sliceLoopUtf8(summary, 500) }
    }
  } catch {
    // A malformed block is not a valid writer stop signal.
  }
  return undefined
}

interface IPiRpcTurnOptions {
  piBin: string
  piArgsPrefix?: readonly string[]
  cliArgs: readonly string[]
  cwd: string
  prompt: string
  timeoutMs: number
  signal?: AbortSignal
  env?: NodeJS.ProcessEnv
}

export interface IPiRpcTurnResult {
  outcome: 'completed' | 'aborted' | 'error'
  assistantText: string
  error?: string
  aborted: boolean
  timedOut: boolean
  agentStarts: number
  agentEnds: number
  agentSettled: boolean
  toolStarts: number
  unexpectedDialogs: { method: string; title: string }[]
  passiveUiMethods: string[]
  nonJsonStdout: string
  stderrTail: string
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function string(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

export function runPiRpcTurn(options: IPiRpcTurnOptions): Promise<IPiRpcTurnResult> {
  const { cwd, env, signal } = options
  const result: IPiRpcTurnResult = {
    outcome: 'error',
    assistantText: '',
    aborted: false,
    timedOut: false,
    agentStarts: 0,
    agentEnds: 0,
    agentSettled: false,
    toolStarts: 0,
    unexpectedDialogs: [],
    passiveUiMethods: [],
    nonJsonStdout: '',
    stderrTail: '',
  }
  if (signal?.aborted) return Promise.resolve({ ...result, outcome: 'aborted', aborted: true })
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1) {
    return Promise.resolve({ ...result, error: 'Pi RPC turn has no time budget.' })
  }

  return new Promise((done) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(options.piBin, [...(options.piArgsPrefix ?? []), ...options.cliArgs], {
        cwd,
        env: env ?? process.env,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      done({ ...result, error: String(error) })
      return
    }
    const stdin = child.stdin!
    const stdout = child.stdout!
    const stderr = child.stderr!
    const decoder = new StringDecoder('utf8')
    const errDecoder = new StringDecoder('utf8')
    let pending = ''
    let pendingBytes = 0
    let accepted = false
    let requestedText = false
    let closing = false
    let terminal = false
    let assistantStopReason = ''
    let assistantError = ''
    let closeTimer: NodeJS.Timeout | undefined
    let killTimer: NodeJS.Timeout | undefined

    const send = (record: object) => {
      if (!stdin.destroyed && !stdin.writableEnded) stdin.write(`${JSON.stringify(record)}\n`)
    }
    const shutdown = (abort: boolean) => {
      if (closing) return
      closing = true
      if (abort) send({ type: 'abort' })
      if (!stdin.destroyed) stdin.end()
      closeTimer = setTimeout(
        () => {
          signalRunnerProcess(child, 'SIGTERM')
          killTimer = setTimeout(() => signalRunnerProcess(child, 'SIGKILL'), TERM_GRACE_MS)
        },
        abort ? ABORT_CLOSE_GRACE_MS : CLEAN_CLOSE_GRACE_MS,
      )
    }
    const fail = (message: string, status: 'error' | 'aborted' = 'error') => {
      if (terminal) return
      terminal = true
      result.outcome = status
      result.error = sliceLoopUtf8(message, MAX_DIAGNOSTIC_BYTES)
      if (status === 'aborted') result.aborted = true
      shutdown(true)
    }
    const completeIfReady = () => {
      if (terminal || closing || !accepted || !result.agentSettled) return
      if (result.agentStarts === 0 || result.agentEnds === 0) {
        fail('Pi settled without a complete agent run.')
      } else if (assistantStopReason === 'error') {
        fail(assistantError || 'Pi assistant reported an error.')
      } else if (assistantStopReason === 'aborted') {
        fail(assistantError || 'Pi assistant turn aborted.', 'aborted')
      } else if (result.assistantText) {
        shutdown(false)
      } else if (!requestedText) {
        requestedText = true
        send({ id: 'last-text', type: 'get_last_assistant_text' })
      }
    }
    const assistant = (raw: unknown) => {
      const message = object(raw)
      if (message?.role !== 'assistant') return false
      assistantStopReason = string(message.stopReason)
      assistantError = string(message.errorMessage)
      let text = ''
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          const content = object(block)
          if (content?.type === 'text') text += `${text ? '\n' : ''}${string(content.text)}`
        }
      }
      result.assistantText = sliceUtf8BytesTail(text.trim(), MAX_ASSISTANT_BYTES)
      return true
    }
    const receive = (line: string) => {
      if (terminal || !line.trim()) return
      let event: Record<string, unknown> | undefined
      try {
        event = object(JSON.parse(line))
      } catch {
        // Non-protocol output can be useful for startup diagnostics.
      }
      if (!event) {
        result.nonJsonStdout = sliceUtf8BytesTail(`${result.nonJsonStdout}${line}\n`, MAX_DIAGNOSTIC_BYTES)
        return
      }
      switch (event.type) {
        case 'response': {
          const data = object(event.data)
          if (event.id === 'prompt-1') {
            if (event.success !== true || data?.disposition === 'handled') {
              fail(string(event.error) || 'Pi did not start the RPC prompt.')
              return
            }
            accepted = true
            completeIfReady()
          } else if (event.id === 'last-text' && requestedText && !closing) {
            if (event.success !== true) {
              fail(string(event.error) || 'Pi could not return the last assistant text.')
              return
            }
            result.assistantText = sliceUtf8BytesTail(string(data?.text).trim(), MAX_ASSISTANT_BYTES)
            shutdown(false)
          }
          break
        }
        case 'extension_ui_request': {
          const method = sliceLoopUtf8(string(event.method), 100)
          if (passiveMethods.has(method)) {
            if (result.passiveUiMethods.length < 64) result.passiveUiMethods.push(method)
          } else {
            const title = sliceLoopUtf8(string(event.title), 500)
            result.unexpectedDialogs.push({ method, title })
            if (typeof event.id === 'string')
              send({ type: 'extension_ui_response', id: event.id, cancelled: true })
            fail(
              `Unexpected Pi extension UI request: ${method || '(unknown method)'}${title ? ` — ${title}` : ''}.`,
            )
          }
          break
        }
        case 'agent_start':
          result.agentStarts++
          assistantStopReason = ''
          assistantError = ''
          result.assistantText = ''
          break
        case 'agent_end':
          result.agentEnds++
          if (Array.isArray(event.messages)) {
            for (let i = event.messages.length - 1; i >= 0; i--) if (assistant(event.messages[i])) break
          }
          break
        case 'agent_settled':
          result.agentSettled = true
          if (event.aborted === true) fail('Pi settled as aborted.', 'aborted')
          else completeIfReady()
          break
        case 'message_end':
          assistant(event.message)
          break
        case 'tool_execution_start':
          result.toolStarts++
          break
        case 'extension_error':
          fail(string(event.error) || 'Pi reported an extension error.')
          break
      }
    }
    const feed = (decoded: string) => {
      if (terminal) return
      const parts = decoded.split('\n')
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!
        pendingBytes += Buffer.byteLength(part)
        if (pendingBytes > MAX_RPC_LINE_BYTES) {
          fail('Pi RPC stdout contained an oversized record.')
          return
        }
        pending += part
        if (i < parts.length - 1) {
          receive(pending.replace(/\r$/, ''))
          pending = ''
          pendingBytes = 0
          if (terminal) return
        }
      }
    }
    const onStdout = (chunk: Buffer) => feed(decoder.write(chunk))
    const onStderr = (chunk: Buffer) => {
      result.stderrTail = sliceUtf8BytesTail(
        result.stderrTail + errDecoder.write(chunk),
        MAX_DIAGNOSTIC_BYTES,
      )
    }
    const onAbort = () => fail('Pi RPC turn aborted by the host.', 'aborted')
    const onError = (error: Error) => fail(error.message)
    const onStdinError = (error: Error) => {
      if (!closing) onError(error)
    }
    const timeout = setTimeout(() => {
      if (terminal) return
      result.timedOut = true
      fail('Pi RPC turn timed out.')
    }, options.timeoutMs)
    stdout.on('data', onStdout)
    stderr.on('data', onStderr)
    stdin.on('error', onStdinError)
    child.once('error', onError)
    child.once('close', (code, exitSignal) => {
      // LF is required; a partial record at EOF cannot establish prompt acceptance or settlement.
      feed(decoder.end())
      result.stderrTail = sliceUtf8BytesTail(result.stderrTail + errDecoder.end(), MAX_DIAGNOSTIC_BYTES)
      if (!terminal) {
        if (code === 0 && accepted && result.agentSettled && closing && !pending.trim()) {
          result.outcome = 'completed'
        } else {
          result.error = `Pi RPC exited without a complete successful turn (exit=${code ?? exitSignal ?? 'unknown'}).`
        }
      }
      clearTimeout(timeout)
      clearTimeout(closeTimer)
      clearTimeout(killTimer)
      signalRunnerProcess(child, 'SIGKILL')
      signal?.removeEventListener('abort', onAbort)
      stdout.off('data', onStdout)
      stderr.off('data', onStderr)
      stdin.off('error', onStdinError)
      child.off('error', onError)
      done(result)
    })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    else send({ id: 'prompt-1', type: 'prompt', message: options.prompt })
  })
}
