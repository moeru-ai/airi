import type { AnalyticsAdapter } from '../analytics'

/**
 * Loads the PostHog analytics adapter for auth flows.
 *
 * A content blocker can reject the provider module; callers degrade to a no-op.
 */
export async function loadAnalyticsProviders(): Promise<AnalyticsAdapter> {
  const { createPosthogAdapter } = await import('./posthog')
  return createPosthogAdapter()
}
