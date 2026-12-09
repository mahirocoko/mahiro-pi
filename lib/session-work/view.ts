import { stripVTControlCharacters } from 'node:util'
import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
export const label = (text: string, max = 180) =>
  Array.from(graphemes.segment(stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ')))
    .slice(0, max)
    .map((part) => part.segment)
    .join('')
export async function workWidget(
  ctx: ExtensionContext,
  key: string,
  lines: string[],
  current: () => boolean,
) {
  if (!ctx.hasUI || ctx.mode !== 'tui') return
  if (lines.length === 0) {
    ctx.ui.setWidget(key, undefined)
    return
  }
  const { truncateToWidth } = await import('@earendil-works/pi-tui')
  if (!current()) return
  ctx.ui.setWidget(
    key,
    (_tui, theme) => ({
      invalidate() {},
      render: (width) =>
        current() ? lines.map((line) => truncateToWidth(theme.fg('muted', line), Math.max(0, width))) : [],
    }),
    { placement: 'aboveEditor' },
  )
}
