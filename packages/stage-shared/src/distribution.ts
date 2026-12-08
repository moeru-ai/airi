import { isStageWeb } from './environment'

/**
 * The store that ships a build. It is the only build-time difference between release builds.
 *
 * - `direct`: the web app, the desktop app from the website, and the Android APK. Builds that set nothing get it.
 * - `steam`: the desktop app on Steam.
 */
export type AppDistribution = 'direct' | 'steam'

/**
 * Who runs the server that a client talks to.
 *
 * - `official`: an official AIRI deployment.
 * - `self-hosted`: a build or a web page that points at another server or runs on another domain.
 * - `development`: a dev server build, or a build that talks to the AIRI staging server.
 */
export type AppDeployment = 'official' | 'self-hosted' | 'development'

/** The public RevenueCat Web Billing key. RevenueCat ships it in every web bundle, so it is not a secret. */
export const REVENUECAT_WEB_KEY = 'rcb_sVbYBvgKQJLQgSUFllenLNokodZU' // cspell:disable-line

const DEFAULT_SERVER_URL = 'https://api.airi.build'
const OFFICIAL_SERVER_HOSTS: readonly string[] = ['api.airi.build']
const STAGING_SERVER_HOSTS: readonly string[] = ['api-dev.airi.build']
const OFFICIAL_WEB_HOSTS: readonly string[] = ['airi.moeru.ai', 'moeru-ai-airi.static.hf.space', 'accounts.airi.build']

/** Reads the store of this build from `VITE_DISTRIBUTION`. */
export function getAppDistribution(): AppDistribution {
  return import.meta.env.VITE_DISTRIBUTION === 'steam' ? 'steam' : 'direct'
}

/** Steam allows in-app purchases only through the Steam Wallet, so Steam builds hide Flux and Capacitor checkout. */
export function isFluxPurchaseDisabled(): boolean {
  return getAppDistribution() === 'steam'
}

/** Steam builds offer only the official providers. */
export function isCustomProvidersDisabled(): boolean {
  return getAppDistribution() === 'steam'
}

/** A build can sell a Capacitor subscription when its store allows outside checkout. */
export function isCapacitorAvailable(): boolean {
  return !isFluxPurchaseDisabled()
}

function hostOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).hostname : undefined
}

/**
 * Decides the deployment from the build mode, the configured API server, and the web page host.
 *
 * Use when: a web page passes its host. A web page on an official domain always talks to an official server.
 *
 * Expects: `pageHost` is undefined for the desktop and mobile apps, whose pages have no public host.
 */
export function resolveAppDeployment(input: { dev: boolean, serverUrl: string, pageHost?: string }): AppDeployment {
  const serverHost = hostOf(input.serverUrl)
  if (input.dev || (serverHost && STAGING_SERVER_HOSTS.includes(serverHost)))
    return 'development'
  if (input.pageHost !== undefined)
    return OFFICIAL_WEB_HOSTS.includes(input.pageHost) ? 'official' : 'self-hosted'
  return serverHost && OFFICIAL_SERVER_HOSTS.includes(serverHost) ? 'official' : 'self-hosted'
}

/** Gets the deployment of the running app. */
export function getAppDeployment(): AppDeployment {
  return resolveAppDeployment({
    dev: import.meta.env.DEV,
    serverUrl: import.meta.env.VITE_SERVER_URL || DEFAULT_SERVER_URL,
    pageHost: isStageWeb() && typeof location !== 'undefined' ? location.hostname : undefined,
  })
}
