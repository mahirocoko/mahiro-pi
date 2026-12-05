import { Type } from 'typebox'

/**
 * Shared optional `maxBytes` response-budget parameter used across fast tools.
 */
export const fastMaxBytesSchema = Type.Optional(
  Type.Integer({
    minimum: 512,
    maximum: 65_536,
    description: 'Maximum UTF-8 byte budget for the inline response (default 8800).',
  }),
)
