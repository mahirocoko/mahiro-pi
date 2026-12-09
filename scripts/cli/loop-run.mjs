import { parseRunnerArgs, runOuterLoop } from '../../lib/loop/runner/index.ts'
import { EXIT_PREFLIGHT_ERROR } from '../../lib/loop/runner/types.ts'

const argv = process.argv.slice(2)
const command = parseRunnerArgs(argv)
const objectiveStart = argv.indexOf('--')
const jsonOutput =
  command.kind === 'run'
    ? command.config.jsonOutput
    : command.kind === 'resume'
      ? command.jsonOutput
      : (objectiveStart === -1 ? argv : argv.slice(0, objectiveStart)).includes('--json')
const controller = new AbortController()
const abort = () => controller.abort()
process.on('SIGINT', abort)
process.on('SIGTERM', abort)
try {
  const result = await runOuterLoop(command, {
    signal: controller.signal,
    onProgress: (message) => process.stderr.write(`${message}\n`),
  })
  process.stdout.write(`${jsonOutput ? JSON.stringify(result) : result.summary}\n`)
  process.exitCode = result.exitCode
} catch (error) {
  const summary = `Loop runner failed: ${error instanceof Error ? error.message : String(error)}`
  process.stdout.write(
    `${jsonOutput ? JSON.stringify({ exitCode: EXIT_PREFLIGHT_ERROR, summary, dryRun: false }) : summary}\n`,
  )
  process.exitCode = EXIT_PREFLIGHT_ERROR
} finally {
  process.off('SIGINT', abort)
  process.off('SIGTERM', abort)
}
