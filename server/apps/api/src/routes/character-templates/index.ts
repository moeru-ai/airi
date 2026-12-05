import type { HonoEnv } from '../../types/hono'

import { ok } from '@proj-airi/backend-shared/http'
import { Hono } from 'hono'
import { object, optional, parse, string } from 'valibot'

import { starterCharacterTemplate } from '../../services/domain/character-templates'

const StarterTemplateQuerySchema = object({
  language: optional(string()),
})

/**
 * Character template routes. They are public, because a device creates its
 * first character before the user signs in.
 *
 * Mounted at `/api/v1/character-templates`.
 */
export function createCharacterTemplateRoutes() {
  return new Hono<HonoEnv>()
    .get('/starter', (c) => {
      const { language } = parse(StarterTemplateQuerySchema, c.req.query())
      // The template changes only with a deployment.
      c.header('Cache-Control', 'public, max-age=3600')
      return ok(c, starterCharacterTemplate(language))
    })
}
