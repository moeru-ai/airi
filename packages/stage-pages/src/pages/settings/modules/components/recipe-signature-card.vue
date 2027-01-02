<script setup lang="ts">
import type { RecipeSignatureView } from '@proj-airi/stage-ui/libs/recipe-signature'
import type { RecipeCase } from '@proj-airi/stage-ui/libs/recipe-signing-cloud'
import type { RecipeSignResult } from '@proj-airi/stage-ui/stores/recipe-signatures'
import type { Recipe } from '@proj-airi/stage-ui/stores/recipes'

import { cardWatermarkClasses } from '@proj-airi/stage-ui/libs/cards/classes'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useRecipeSignaturesStore } from '@proj-airi/stage-ui/stores/recipe-signatures'
import { Alert, Avatar, Button, CopyableLabel, Input, SelectTab, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { getYear, intlFormat } from 'date-fns'
import { millisecondsInSecond } from 'date-fns/constants'
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'

import { useRecipeAuthors } from '../../../../composables/use-recipe-authors'
import { EDGE_MOTION, moveBottomEdge, useSweep } from '../../../../composables/use-sweep'
import { isSignable, useRecipeStandings } from './recipe-standings'

/**
 * The signature of one recipe: what it proves, who signed it, its license, and what it comes from. The owner signs the
 * recipe here, and gives an own signed recipe another license.
 */
const props = defineProps<{
  recipe: Recipe
  view: RecipeSignatureView
  /** The block of the recipe. A blocked recipe takes no signature. */
  block?: RecipeCase
  /** The edit page keeps unsaved fields. A signature holds for the saved recipe, so it waits for them. */
  dirty: boolean
}>()

type Release = NonNullable<RecipeSignatureView['release']>
type SignFailure = Exclude<RecipeSignResult, { state: 'signed' }>

const { t, locale } = useI18n()
const auth = useAuthStore()
const signatures = useRecipeSignaturesStore()
const { nameOf, ownershipOf, isOwn, avatarOf, ownAvatar } = useRecipeAuthors()
const { labels } = useRecipeStandings()
const reducedMotion = usePreferredReducedMotion()
/** Asks Cloud again whose recipe it is. */
const identifying = ref(false)
async function identify() {
  if (!props.view.release)
    return
  identifying.value = true
  await signatures.lookUpAuthors([props.view.release.author.id])
  identifying.value = false
}
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)

const LICENSE_URLS: Readonly<Record<string, string>> = {
  'MIT': 'https://spdx.org/licenses/MIT.html',
  'PolyForm-Noncommercial-1.0.0': 'https://polyformproject.org/licenses/noncommercial/1.0.0',
  'CC0-1.0': 'https://creativecommons.org/publicdomain/zero/1.0/legalcode',
}
/** The license without a copyright notice. */
const NO_NOTICE = 'CC0-1.0'
const licenses = computed(() => [
  { value: 'MIT', label: t('settings.pages.modules.memory-long-term.recipes.signature.licenses.mit.title'), description: t('settings.pages.modules.memory-long-term.recipes.signature.licenses.mit.description') },
  { value: 'PolyForm-Noncommercial-1.0.0', label: t('settings.pages.modules.memory-long-term.recipes.signature.licenses.noncommercial.title'), description: t('settings.pages.modules.memory-long-term.recipes.signature.licenses.noncommercial.description') },
  { value: NO_NOTICE, label: t('settings.pages.modules.memory-long-term.recipes.signature.licenses.cc0.title'), description: t('settings.pages.modules.memory-long-term.recipes.signature.licenses.cc0.description') },
])
/** A license as the page names it. Another client can sign with a license that this page does not offer. */
const licenseOf = (id: string) => licenses.value.find(license => license.value === id)

const release = computed(() => props.view.release)
/** Whether Cloud said whose recipe it is. The version, the sources, and the copyright name of a signature depend on it. */
const identified = computed(() => !release.value || ownershipOf(release.value.author) !== undefined)
const own = computed(() => release.value !== undefined && ownershipOf(release.value.author) === true)
const signedIn = computed(() => signatures.signedIn)

/** The signature of the owner holds for the saved recipe, and the owner picks another license for it. */
const relicensing = ref(false)
const signable = computed(() => isSignable(props.recipe, props.view.standing, props.block !== undefined))
const drafting = computed(() => signedIn.value && !props.block && identified.value && (signable.value || (relicensing.value && own.value)))
/** The request for the author failed. A signature and a change of the license both wait for its answer. */
const unidentified = computed(() => signedIn.value && !props.block && release.value !== undefined
  && (signable.value || props.view.standing === 'valid') && signatures.lookUps.get(release.value.author.id) === 'failed')
const nextVersion = computed(() => own.value && release.value ? release.value.version + 1 : 1)

/** The owner can give the signed recipe another license. */
const changeable = computed(() => signedIn.value && !props.block && own.value && props.view.standing === 'valid' && !drafting.value)

const NO_SOURCES: readonly NonNullable<Release['sources']>[number][] = Object.freeze([])
/** The recipes that a new signature names as its sources, the direct one first. */
const sources = computed<readonly NonNullable<Release['sources']>[number][]>(() => {
  if (!release.value)
    return NO_SOURCES
  const origin = release.value.sources ?? NO_SOURCES
  return drafting.value && !own.value && props.view.confirmed ? [release.value, ...origin] : origin
})

const license = ref('')
const holder = ref('')
function resetTerms() {
  // An adapted recipe starts with the license of its source.
  license.value = licenseOf(release.value?.license ?? '')?.value ?? ''
  holder.value = (own.value ? release.value?.copyright?.holder : undefined) ?? auth.user?.name ?? ''
}
resetTerms()
// The form opens after Cloud says whose recipe it is. Only a new session takes that answer back, for example a sign-out,
// and the next account starts with its own terms.
watch(identified, (known) => {
  if (known)
    resetTerms()
  else
    relicensing.value = false
})
const holds = computed(() => license.value !== NO_NOTICE)
const year = computed(() => (own.value ? release.value?.copyright?.year : undefined) ?? getYear(Date.now()))
const sameTerms = computed(() => props.view.standing === 'valid' && license.value === release.value?.license && (holds.value ? holder.value.trim() : undefined) === release.value?.copyright?.holder)
const ready = computed(() => license.value !== '' && (!holds.value || holder.value.trim() !== '') && !sameTerms.value && !props.dirty)

/** The owner takes the change of the license back, so the edge goes back too. */
let back = false
const signing = ref(false)
const failure = shallowRef<SignFailure>()
/** Cloud can refuse to renew the signature of the recipe without a press too, after its key leaked. */
const refusedRenewal = computed(() => signatures.refusals.get(props.recipe.signed?.payload ?? ''))
const shownFailure = computed(() => failure.value ?? refusedRenewal.value)
/** A changed recipe keeps the signature of an earlier version, so a refused renewal is about that version. */
const blockedTitle = computed(() => props.view.standing === 'changed' && release.value && shownFailure.value === refusedRenewal.value
  ? t('settings.pages.modules.memory-long-term.recipes.signature.version_blocked', { version: release.value.version })
  : t('settings.pages.modules.memory-long-term.recipes.signature.standings.blocked'))
watch([license, holder], () => failure.value = undefined)
async function submit() {
  back = false
  signing.value = true
  const result = await signatures.sign(props.recipe, { license: license.value, copyrightHolder: holds.value ? holder.value.trim() : undefined })
  failure.value = result.state === 'signed' ? undefined : result
  if (result.state !== 'signed')
    signing.value = false
}
// The button waits until the page shows the new signature, so it never offers the same signature again in between.
watch(() => props.view, (next, before) => {
  signing.value = false
  if (next.release?.version === before.release?.version)
    return
  relicensing.value = false
  resetTerms()
})
function cancel() {
  back = true
  relicensing.value = false
  failure.value = undefined
  resetTerms()
}

const hostOf = (issuer: string) => URL.canParse(issuer) ? new URL(issuer).host : issuer
const versionOf = (version: number) => t('settings.pages.modules.memory-long-term.recipes.signature.version', { version })

/** Gray before a signature, and the theme color with one. Amber is not confirmed, and red is wrong. */
type Tone = 'plain' | 'signed' | 'warning' | 'danger'
const TONE_CLASSES: Record<Tone, { fill: string, icon: string }> = {
  plain: { fill: 'from-neutral-200 to-neutral-200/50 dark:from-neutral-700 dark:to-neutral-700/50', icon: 'i-mingcute:quill-pen-fill text-neutral-500!' },
  signed: { fill: 'from-primary-200 to-primary-100 dark:from-primary-900/80 dark:to-primary-950/70', icon: 'i-mingcute:quill-pen-fill text-primary-500!' },
  warning: { fill: 'from-amber-200 to-amber-100 dark:from-amber-900/60 dark:to-amber-950/50', icon: 'i-mingcute:warning-fill text-amber-600!' },
  danger: { fill: 'from-red-200 to-red-100 dark:from-red-900/70 dark:to-red-950/60', icon: 'i-mingcute:close-circle-fill text-red-600!' },
}

function unsignedText() {
  if (!props.recipe.approved)
    return props.recipe.source === 'imported' ? t('settings.pages.modules.memory-long-term.recipes.signature.unsigned_file') : t('settings.pages.modules.memory-long-term.recipes.signature.unsigned_waiting')
  return signedIn.value ? t('settings.pages.modules.memory-long-term.recipes.signature.unsigned') : t('settings.pages.modules.memory-long-term.recipes.signature.unsigned_signed_out')
}

function changedText(version: number) {
  if (!props.recipe.approved)
    return t('settings.pages.modules.memory-long-term.recipes.signature.changed_waiting', { version })
  if (!signedIn.value)
    return t('settings.pages.modules.memory-long-term.recipes.signature.changed_signed_out', { version })
  if (!identified.value)
    return t('settings.pages.modules.memory-long-term.recipes.signature.changed_unidentified', { version })
  return own.value
    ? t('settings.pages.modules.memory-long-term.recipes.signature.changed_own', { version, next: nextVersion.value })
    : t('settings.pages.modules.memory-long-term.recipes.signature.changed_other', { version })
}

/** The verdict at the top of the card, and what it means for the owner. */
const verdict = computed<{ tone: Tone, title: string, text: string, note?: string }>(() => {
  if (props.block) {
    return {
      tone: 'danger',
      title: t('settings.pages.modules.memory-long-term.recipes.signature.standings.blocked'),
      text: t('settings.pages.modules.memory-long-term.recipes.signature.blocked', { reason: props.block.reason }),
      note: t('settings.pages.modules.memory-long-term.recipes.signature.case', { id: props.block.caseId }),
    }
  }
  const version = release.value?.version ?? 1
  if (relicensing.value)
    return { tone: 'plain', title: t('settings.pages.modules.memory-long-term.recipes.signature.license_change'), text: t('settings.pages.modules.memory-long-term.recipes.signature.license_change_note', { version, next: nextVersion.value }) }
  const title = labels.value[props.view.standing]
  switch (props.view.standing) {
    case 'unsigned': return { tone: 'plain', title, text: unsignedText() }
    case 'changed': return { tone: 'plain', title, text: changedText(version) }
    case 'unchecked': return { tone: 'warning', title, text: t('settings.pages.modules.memory-long-term.recipes.signature.unchecked') }
    case 'foreign': return { tone: 'warning', title, text: t('settings.pages.modules.memory-long-term.recipes.signature.foreign', { server: hostOf(release.value?.issuer ?? '') }) }
    case 'newer': return { tone: 'warning', title, text: t('settings.pages.modules.memory-long-term.recipes.signature.newer') }
    case 'invalid': return { tone: 'danger', title, text: t('settings.pages.modules.memory-long-term.recipes.signature.invalid') }
    default: return { tone: 'signed', title, text: t('settings.pages.modules.memory-long-term.recipes.signature.valid') }
  }
})

const asksSignIn = computed(() => !signedIn.value && !props.block && (props.view.standing === 'unchecked' || signable.value))

/** Who signs under the verdict: the owner while a signature is in preparation, otherwise the author of the signature. */
const signer = computed<{ id?: string, name: string, src?: string | null, seed?: string, edition: string } | undefined>(() => {
  if (drafting.value)
    return { name: auth.user?.name ?? '', ...ownAvatar.value, edition: versionOf(nextVersion.value) }
  if (!release.value)
    return undefined
  const { author, version, issuedAt } = release.value
  const time = intlFormat(issuedAt, { dateStyle: 'long', timeStyle: 'short' }, { locale: locale.value })
  return { id: author.id, name: nameOf(author), ...avatarOf(author, isOwn(props.recipe, props.view)), edition: `${versionOf(version)} · ${time}` }
})
const shortId = (id: string) => `#${id.slice(0, 8)}`

const terms = computed(() => {
  if (drafting.value)
    return { license: license.value, notice: holds.value }
  return release.value && { license: release.value.license, notice: release.value.copyright !== undefined }
})
const details = computed(() => {
  if (!release.value || drafting.value)
    return []
  const { recipeId, author, content, issuer, license: spdx } = release.value
  return [
    { label: t('settings.pages.modules.memory-long-term.recipes.signature.license_id'), value: spdx, href: LICENSE_URLS[spdx] },
    { label: t('settings.pages.modules.memory-long-term.recipes.signature.recipe_id'), value: recipeId },
    { label: t('settings.pages.modules.memory-long-term.recipes.signature.author_id'), value: author.id },
    { label: t('settings.pages.modules.memory-long-term.recipes.signature.content_hash'), value: content, text: `${content.slice(0, 17)}…${content.slice(-8)}` },
    { label: t('settings.pages.modules.memory-long-term.recipes.signature.server'), value: hostOf(issuer) },
  ]
})

/** The details stay while the edge crosses them. */
const shownDetails = computed<typeof details.value>(before => details.value.length ? details.value : before ?? details.value)

function sourceLine(source: Release | NonNullable<Release['sources']>[number]) {
  return [nameOf(source.author), licenseOf(source.license)?.label ?? source.license, source.copyright && `© ${source.copyright.year} ${source.copyright.holder}`].filter(Boolean).join(' · ')
}

/** The first pick of a license puts the thumb on it at once. Later picks slide it. */
const picked = ref(license.value !== '')
watch(license, () => requestAnimationFrame(() => picked.value = license.value !== ''))
/** The hint before the first pick, and then the description of each option. */
const descriptions = computed(() => [t('settings.pages.modules.memory-long-term.recipes.signature.license_hint'), ...licenses.value.map(option => option.description)])
const described = computed(() => licenses.value.findIndex(option => option.value === terms.value?.license) + 1)

const card = useTemplateRef<HTMLElement>('card')
const head = useTemplateRef<HTMLElement>('head')
const foot = useTemplateRef<HTMLElement>('foot')
const licenseRow = useTemplateRef<HTMLElement>('licenseRow')
const licenseName = useTemplateRef<HTMLElement>('licenseName')

const sweep = useSweep(() => card.value, () => back)

// The new description replaces the old one in its place. Its edge goes the way of the thumb of `SelectTab`, and takes the
// timing that the thumb has in its styles. The first pick shows the thumb at once, and the edge then has its own timing.
const descriptionBox = useTemplateRef<HTMLElement>('descriptionBox')
let thumbGoesBack = false
watch(described, (now, before) => thumbGoesBack = now < before, { flush: 'sync' })
function thumbMotion() {
  const group = licenseRow.value?.querySelector('[role=radiogroup]')
  const { transitionDuration, transitionTimingFunction } = group ? getComputedStyle(group, '::before') : { transitionDuration: '', transitionTimingFunction: '' }
  const duration = Number.parseFloat(transitionDuration) * millisecondsInSecond
  return duration ? { duration, easing: transitionTimingFunction } : EDGE_MOTION
}
const descriptionSweep = useSweep(() => descriptionBox.value, () => thumbGoesBack, thumbMotion)

/** The head shows another verdict or another signer. */
const headKey = computed(() => [verdict.value.tone, verdict.value.title, verdict.value.text, verdict.value.note, signer.value?.edition, drafting.value].join('\n'))
/** What the foot holds: the buttons of a signature in preparation, the details of a signature, or nothing. */
const footKey = computed(() => drafting.value ? 'actions' : details.value.length ? 'details' : '')
const layerOf = (box: HTMLElement | null) => box?.querySelector<HTMLElement>(':scope > [data-layer]:not([data-leaving])')

watch(headKey, () => {
  if (!sweep.still.value)
    void moveBottomEdge(head.value, () => layerOf(head.value))
}, { flush: 'pre' })
watch(footKey, () => {
  if (!sweep.still.value)
    void moveBottomEdge(foot.value, () => layerOf(foot.value))
}, { flush: 'pre' })

function leaveLayer(element: Element, done: () => void) {
  element.setAttribute('data-leaving', '')
  sweep.leave(element, done)
}

// The name of the license is in both states: in its option, and at the start of the row. One copy slides between the two
// places, and takes the size and the color of the text there on its way. The option hides its own text until then.
const sliding = ref(false)
watch(drafting, async (now) => {
  const row = licenseRow.value
  const index = licenses.value.findIndex(option => option.value === (release.value?.license ?? license.value))
  if (sweep.still.value || !row || index < 0)
    return
  const optionText = () => row.querySelectorAll('[role=radio]')[index]?.querySelector<HTMLElement>('span:last-child')
  const lookOf = (text: HTMLElement) => {
    const { left, top, height } = text.getBoundingClientRect()
    const { color, fontSize } = getComputedStyle(text)
    return { left, middle: top + height / 2, size: Number.parseFloat(fontSize), color }
  }
  // The options that leave do not follow the update, so their text is read and hidden before it.
  let text = now ? undefined : optionText()
  let there = text && lookOf(text)
  sliding.value = true
  await nextTick()
  const name = licenseName.value
  if (now) {
    text = optionText()
    there = text && lookOf(text)
  }
  if (name && text && there) {
    text.style.opacity = '0'
    const here = lookOf(name)
    const atRest: Keyframe = { transform: 'none', color: here.color }
    const onOption: Keyframe = { transform: `translate(${there.left - here.left}px, ${there.middle - here.middle}px) scale(${there.size / here.size})`, color: there.color }
    // A cancelled animation ends the slide too.
    await name.animate(now ? [atRest, onOption] : [onOption, atRest], EDGE_MOTION).finished.catch(() => {})
    text.style.opacity = ''
  }
  sliding.value = false
}, { flush: 'pre' })

async function relicense() {
  back = false
  resetTerms()
  relicensing.value = true
  await nextTick()
  licenseRow.value?.querySelector<HTMLElement>('[role=radio][data-state=checked]')?.focus({ preventScroll: true })
}

/** Two states of one place lie on each other while the edge crosses them. */
const STACK = 'grid [&>*]:[grid-area:1/1]'
const LABEL = 'm-0 text-xs font-normal text-neutral-500 dark:text-neutral-400'
</script>

<template>
  <article ref="card" :class="['overflow-hidden rounded-2xl', 'bg-neutral-100 dark:bg-neutral-800']">
    <header ref="head" :class="['overflow-hidden', STACK]">
      <Transition :css="false" @enter="sweep.enter" @leave="leaveLayer">
        <div :key="headKey" data-layer :class="['relative isolate overflow-hidden p-5', 'flex flex-col gap-7', 'bg-white dark:bg-neutral-900']">
          <div :class="['pointer-events-none absolute inset-0 overflow-hidden -z-1', 'bg-gradient-to-br', TONE_CLASSES[verdict.tone].fill]" aria-hidden="true">
            <span :class="[cardWatermarkClasses, 'text-[148px]!', TONE_CLASSES[verdict.tone].icon]" />
          </div>

          <div :class="['flex flex-col gap-2']" role="status">
            <h2 :class="['m-0', 'text-[32px] font-semibold leading-tight tracking-tight']">
              {{ verdict.title }}
            </h2>
            <p :class="['m-0 max-w-sm break-words', 'text-sm leading-relaxed', 'text-neutral-700 dark:text-neutral-200']">
              {{ verdict.text }}
            </p>
            <p v-if="verdict.note" :class="['m-0', 'text-xs leading-relaxed', 'text-neutral-700 dark:text-neutral-200']">
              {{ verdict.note }}
            </p>
          </div>

          <div v-if="signer || asksSignIn" :class="['min-h-10 flex items-center gap-3']">
            <template v-if="signer">
              <Avatar :src="signer.src" :seed="signer.seed" :class="['size-10 shrink-0 rounded-full']" />
              <div :class="['min-w-0 flex flex-1 flex-col']">
                <span :class="['flex items-center gap-1.5', 'text-sm font-semibold']">
                  <span :class="['truncate']">{{ signer.name }}</span>
                  <span v-if="signer.id" :class="['shrink-0', 'font-mono text-xs font-normal', 'text-neutral-600 dark:text-neutral-300']">{{ shortId(signer.id) }}</span>
                  <RouterLink
                    v-if="drafting"
                    to="/settings/account"
                    :title="t('settings.pages.modules.memory-long-term.recipes.signature.edit_nickname')"
                    :aria-label="t('settings.pages.modules.memory-long-term.recipes.signature.edit_nickname')"
                    :class="[
                      '-my-1 grid size-6 shrink-0 place-items-center rounded-md', 'text-neutral-600 dark:text-neutral-300',
                      'transition-colors duration-150 hover:bg-black/8 dark:hover:bg-white/12',
                      'outline-none focus-visible:outline-2 focus-visible:outline-primary-400',
                    ]"
                  >
                    <span :class="['i-mingcute:edit-2-line', 'text-sm']" aria-hidden="true" />
                  </RouterLink>
                </span>
                <span :class="['text-xs', 'text-neutral-600 dark:text-neutral-300']">{{ signer.edition }}</span>
              </div>
            </template>
            <Button v-if="asksSignIn" variant="primary" :label="t('settings.pages.modules.memory-long-term.recipes.signature.sign_in')" :class="['shrink-0', signer ? '' : 'ms-auto']" @click="auth.requestLogin()" />
          </div>
        </div>
      </Transition>
    </header>

    <div v-if="terms" :class="['p-5', 'flex flex-col']" :inert="signing">
      <div :class="['flex flex-col']">
        <section :class="['flex flex-col gap-1']">
          <div :class="['min-h-7 flex items-center justify-between gap-3']">
            <h3 :class="[LABEL]">
              {{ t('settings.pages.modules.memory-long-term.recipes.signature.license') }}
            </h3>
            <Transition :css="false" @enter="sweep.enter" @leave="sweep.leave">
              <div v-if="changeable">
                <Button size="sm" :label="t('settings.pages.modules.memory-long-term.recipes.signature.license_change')" @click="relicense" />
              </div>
            </Transition>
          </div>
          <div ref="licenseRow" :class="['relative min-h-9 items-center', STACK]">
            <span v-if="terms.license && (!drafting || sliding)" ref="licenseName" :class="['relative z-1 origin-left justify-self-start', 'text-sm font-medium', drafting ? 'pointer-events-none' : '']">{{ licenseOf(release?.license ?? terms.license)?.label ?? terms.license }}</span>
            <Transition :css="false" @enter="sweep.enter" @leave="sweep.leave">
              <!-- A style of the app stops every transition on the root of `SelectTab`, so the edge crosses this wrapper. -->
              <div v-if="drafting">
                <SelectTab
                  v-model="license"
                  tab-space="compact"
                  :options="licenses"
                  :aria-label="t('settings.pages.modules.memory-long-term.recipes.signature.license')"
                  :class="['bg-white! dark:bg-neutral-900! shadow-sm!', '[&_[role=radio]]:min-w-0 [&_[role=radio]]:px-2! [&_[role=radio]]:py-2! lt-sm:[&_[role=radio]]:px-1! lt-sm:[&_[role=radio]]:text-xs!', picked ? '' : 'before:transition-none!']"
                />
              </div>
            </Transition>
          </div>
          <!-- Every description takes part in the size of the box, so a pick moves nothing below it. -->
          <div v-if="!terms.license || licenseOf(terms.license)" ref="descriptionBox" :class="['w-fit', STACK, 'text-xs leading-relaxed', 'text-neutral-600 dark:text-neutral-300']">
            <span v-for="text in descriptions" :key="text" :class="['invisible']" aria-hidden="true">{{ text }}</span>
            <Transition :css="false" @enter="descriptionSweep.enter" @leave="descriptionSweep.leave">
              <p :key="described" :class="['m-0']">
                {{ descriptions[described] }}
              </p>
            </Transition>
          </div>
        </section>

        <!-- The gap above the copyright is inside the part that opens and closes, so nothing moves after the motion. -->
        <TransitionVertical :duration="edgeDuration">
          <div v-if="terms.notice">
            <section :class="['flex flex-col gap-1 pt-4']">
              <h3 :class="[LABEL]">
                {{ t('settings.pages.modules.memory-long-term.recipes.signature.copyright') }}
              </h3>
              <!-- The text stays in its place. The field comes over it. -->
              <div :class="['relative h-9 flex items-center', 'text-sm font-medium']">
                <span :class="['shrink-0']">©&nbsp;{{ drafting ? year : release?.copyright?.year }}</span>
                <span :class="['relative min-w-0 flex-1 items-center', STACK]">
                  <span :class="['truncate pl-2.5']" :aria-hidden="drafting">{{ drafting ? holder : release?.copyright?.holder }}</span>
                  <Transition :css="false" @enter="sweep.enter" @leave="sweep.leave">
                    <div v-if="drafting">
                      <Input v-model="holder" :aria-label="t('settings.pages.modules.memory-long-term.recipes.signature.copyright_holder')" :class="['font-medium', 'bg-white! dark:bg-neutral-900!']" />
                    </div>
                  </Transition>
                </span>
              </div>
            </section>
          </div>
        </TransitionVertical>

        <section v-if="sources.length" :class="['flex flex-col gap-2 pt-4']">
          <h3 :class="[LABEL]">
            {{ t('settings.pages.modules.memory-long-term.recipes.signature.sources') }}
          </h3>
          <!-- The direct source comes first, and the origin comes last. -->
          <ol :class="['m-0 list-none p-0']">
            <li v-for="(source, index) in sources" :key="`${source.recipeId}:${source.version}`" :class="['flex gap-3']">
              <span :class="['flex flex-col items-center']" aria-hidden="true">
                <Avatar v-bind="avatarOf(source.author)" :class="['size-7 shrink-0 rounded-full']" />
                <span v-if="index < sources.length - 1" :class="['my-1 w-0.5 flex-1 rounded-full', 'bg-neutral-300 dark:bg-neutral-600']" />
              </span>
              <span :class="['min-w-0 flex flex-1 flex-col', index < sources.length - 1 ? 'pb-4' : '']">
                <span :class="['break-words', 'text-sm font-medium leading-5']">{{ source.name }}<span :class="['ml-1.5', 'text-xs font-normal', 'text-neutral-500 dark:text-neutral-400']">{{ versionOf(source.version) }}</span></span>
                <span :class="['break-words', 'text-xs leading-5', 'text-neutral-600 dark:text-neutral-300']">{{ sourceLine(source) }}</span>
              </span>
            </li>
          </ol>
        </section>
      </div>

      <!-- The foot closes the card: the buttons while a signature is in preparation, and the details of a signature after it. -->
      <div ref="foot" :class="['items-start', STACK]">
        <Transition :css="false" @enter="sweep.enter" @leave="leaveLayer">
          <div v-if="footKey === 'actions'" key="actions" data-layer :class="['pt-5 flex items-center justify-end gap-2']">
            <p v-if="dirty" :class="[LABEL, 'mr-auto!']">
              {{ t('settings.pages.modules.memory-long-term.recipes.signature.unsaved') }}
            </p>
            <Button v-if="relicensing" :label="t('settings.pages.modules.memory-long-term.recipes.cancel')" :disabled="signing" @click="cancel" />
            <Button variant="primary" :label="t('settings.pages.modules.memory-long-term.recipes.signature.sign')" :disabled="!ready" :loading="signing" :class="['min-w-24']" @click="submit" />
          </div>
          <dl v-else-if="footKey === 'details'" key="details" data-layer :class="['m-0 pt-5', 'grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5', 'text-[11px] leading-5', 'text-neutral-500 dark:text-neutral-400']">
            <template v-for="detail in shownDetails" :key="detail.label">
              <dt>{{ detail.label }}</dt>
              <dd :class="['m-0 font-mono']">
                <CopyableLabel :value="detail.value">
                  <a v-if="detail.href" :href="detail.href" target="_blank" rel="noreferrer" :title="t('settings.pages.modules.memory-long-term.recipes.signature.license_open')" :class="['rounded text-inherit no-underline', 'transition-colors duration-150 hover:text-neutral-800 dark:hover:text-neutral-100', 'outline-none focus-visible:outline-2 focus-visible:outline-primary-400']">{{ detail.value }}</a>
                  <template v-else>
                    {{ detail.text ?? detail.value }}
                  </template>
                </CopyableLabel>
              </dd>
            </template>
          </dl>
        </Transition>
      </div>

      <TransitionVertical :duration="edgeDuration">
        <div v-if="unidentified">
          <div :class="['pt-4']">
            <Alert tone="warning" live="polite" actions-placement="end">
              {{ t('settings.pages.modules.memory-long-term.recipes.signature.author_failed') }}
              <template #actions>
                <Button size="sm" icon="i-mingcute:refresh-2-line" :label="t('settings.pages.modules.memory-long-term.recipes.signature.retry')" :loading="identifying" @click="identify" />
              </template>
            </Alert>
          </div>
        </div>
      </TransitionVertical>

      <TransitionVertical :duration="edgeDuration">
        <!-- After the block reaches this device, the head of the card shows it. -->
        <div v-if="shownFailure && !block">
          <div :class="['pt-4']">
            <Alert v-if="shownFailure.state === 'failed'" tone="warning" live="polite">
              {{ t('settings.pages.modules.memory-long-term.recipes.signature.failed') }}
            </Alert>
            <Alert
              v-else
              :tone="shownFailure.state === 'revoked' ? 'danger' : 'warning'"
              :title="shownFailure.state === 'revoked' ? blockedTitle : t('settings.pages.modules.memory-long-term.recipes.signature.taken_down')"
              live="polite"
            >
              {{ t('settings.pages.modules.memory-long-term.recipes.signature.reason', { reason: shownFailure.reason, id: shownFailure.caseId }) }}
            </Alert>
          </div>
        </div>
      </TransitionVertical>
    </div>
  </article>
</template>
