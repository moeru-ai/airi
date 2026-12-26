import type { AnalyticsAdapter, AnalyticsAdapterOptions } from './client'

/**
 * Loads the PostHog analytics adapter.
 *
 * Use as the loader of `configureAnalyticsAdapter` in each stage app.
 * A content blocker can reject the provider module; callers degrade to a no-op.
 */
export async function loadAnalyticsProviders(options: AnalyticsAdapterOptions): Promise<AnalyticsAdapter> {
  const { createPosthogAdapter } = await import('./posthog')
  return createPosthogAdapter(options)
}
