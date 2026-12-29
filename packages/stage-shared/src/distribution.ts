import { isStageWeb } from './environment'

/**
 * The store that ships a build. It is the only build-time difference between release builds.
 *
 * - `direct`: the web app, the desktop app from the website, and the Android APK. Builds that set nothing get it.
 * - `steam`: the desktop app on Steam.
 */
export type AppDistribution = 'direct' | 'steam'

/**
 * Who runs the server that a client talks to. Analytics reports it as `app_deployment`.
 *
 * - `hosted`: the AIRI team hosts the server and the web pages.
 * - `self-hosted`: a build or a web page that points at another server or runs on another domain.
 * - `development`: a dev server build, or a build that talks to the AIRI staging server.
 */
export type AppDeployment = 'hosted' | 'self-hosted' | 'development'

/** The public RevenueCat Web Billing key. RevenueCat ships it in every web bundle, so it is not a secret. */
export const REVENUECAT_WEB_KEY = 'rcb_sVbYBvgKQJLQgSUFllenLNokodZU' // cspell:disable-line

const DEFAULT_SERVER_URL = 'https://api.airi.build'
const HOSTED_SERVER_HOSTS: readonly string[] = ['api.airi.build']
const STAGING_SERVER_HOSTS: readonly string[] = ['api-dev.airi.build']
const HOSTED_WEB_HOSTS: readonly string[] = ['airi.moeru.ai', 'moeru-ai-airi.static.hf.space', 'accounts.airi.build']

/** What the store of a build allows. Add a row to {@link DISTRIBUTION_CAPABILITIES} for each new store. */
export interface DistributionCapabilities {
  /** The app sells Flux and the Capacitor subscription through its own checkout. */
  outsideCheckout: boolean
  /** The user can add a provider with their own key or a local model. */
  customProviders: boolean
}

/**
 * The rules of each store. They live in code, not in Cloud flags, so they hold offline and a Cloud change cannot
 * break them.
 */
export const DISTRIBUTION_CAPABILITIES: Readonly<Record<AppDistribution, Readonly<DistributionCapabilities>>> = {
  direct: { outsideCheckout: true, customProviders: true },
  // Steam allows in-app purchases only through the Steam Wallet, and allows no custom providers.
  steam: { outsideCheckout: false, customProviders: false },
}

/** Reads the store of this build from `VITE_DISTRIBUTION`. */
export function getAppDistribution(): AppDistribution {
  return import.meta.env.VITE_DISTRIBUTION === 'steam' ? 'steam' : 'direct'
}

/** Gets what the store of this build allows. */
export function getDistributionCapabilities(): Readonly<DistributionCapabilities> {
  return DISTRIBUTION_CAPABILITIES[getAppDistribution()]
}

/** True when the store of this build forbids Flux and Capacitor checkout. */
export function isFluxPurchaseDisabled(): boolean {
  return !getDistributionCapabilities().outsideCheckout
}

/** True when the store of this build offers only the official providers. */
export function isCustomProvidersDisabled(): boolean {
  return !getDistributionCapabilities().customProviders
}

const steamSettings = new Set([
  'account',
  'airi-card',
  'memory',
  'models',
  'model-library',
  'scene',
  'usage',
])
const steamModules = new Set([
  'consciousness',
  'speech',
  'vision',
  'hearing',
  'stickers',
  'beat-sync',
  'memory-long-term-memories',
  'memory-long-term-recipes',
])
const steamSystemPages = new Set(['general', 'permissions', 'color-scheme', 'window-shortcuts'])

/** Steam menus and navigation share this list so a new integration needs an explicit review. */
export function isSettingsPathAllowed(path: string): boolean {
  if (!isCustomProvidersDisabled())
    return true

  const [root, area, page] = path.toLowerCase().split(/[?#]/, 1)[0].split('/').filter(Boolean)
  if (root === 'devtools' || root === 'v2')
    return false
  if (root !== 'settings' || !area)
    return true
  if (area === 'data')
    return !page
  if (area === 'modules')
    return !page || steamModules.has(page)
  if (area === 'system')
    return !page || steamSystemPages.has(page)
  return steamSettings.has(area)
}

/** A build can sell a Capacitor subscription when its store allows outside checkout. */
export function isCapacitorAvailable(): boolean {
  return getDistributionCapabilities().outsideCheckout
}

function hostOf(url: string): string | undefined {
  // `URL.canParse` needs Safari 17. The mobile app supports iOS 15.
  try {
    return new URL(url).hostname
  }
  catch {
    return undefined
  }
}

/**
 * Decides the deployment from the build mode, the configured API server, and the web page host.
 *
 * Use when: a web page passes its host. A web page on a hosted domain always talks to a hosted server.
 *
 * Expects: `pageHost` is undefined for the desktop and mobile apps, whose pages have no public host.
 */
export function resolveAppDeployment(input: { dev: boolean, serverUrl: string, pageHost?: string }): AppDeployment {
  const serverHost = hostOf(input.serverUrl)
  if (input.dev || (serverHost && STAGING_SERVER_HOSTS.includes(serverHost)))
    return 'development'
  if (input.pageHost !== undefined)
    return isHostedWebHost(input.pageHost) ? 'hosted' : 'self-hosted'
  return serverHost && HOSTED_SERVER_HOSTS.includes(serverHost) ? 'hosted' : 'self-hosted'
}

/** True when a web page host is a domain that the AIRI team hosts. Analytics reports other hosts as a placeholder. */
export function isHostedWebHost(host: string): boolean {
  return HOSTED_WEB_HOSTS.includes(host)
}

/** True when the running app is a web page on a domain that the AIRI team does not host, for example a self-hosted or staging page. */
export function isUnhostedWebPage(): boolean {
  return isStageWeb() && typeof location !== 'undefined' && !isHostedWebHost(location.hostname)
}

/** Gets the deployment of the running app. */
export function getAppDeployment(): AppDeployment {
  return resolveAppDeployment({
    dev: import.meta.env.DEV,
    serverUrl: import.meta.env.VITE_SERVER_URL || DEFAULT_SERVER_URL,
    pageHost: isStageWeb() && typeof location !== 'undefined' ? location.hostname : undefined,
  })
}
