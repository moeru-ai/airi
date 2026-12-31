<script setup lang="ts">
import type { RecipeSignatureView } from '@proj-airi/stage-ui/libs/recipe-signature'
import type { RecipeCase, RecipeSignResult } from '@proj-airi/stage-ui/stores/recipe-signatures'
import type { Recipe } from '@proj-airi/stage-ui/stores/recipes'

import { cardWatermarkClasses } from '@proj-airi/stage-ui/libs/cards/classes'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useRecipeSignaturesStore } from '@proj-airi/stage-ui/stores/recipe-signatures'
import { Alert, Avatar, Button, CopyableLabel, Input, SelectTab, TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING, TransitionVertical } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { getYear, intlFormat } from 'date-fns'
import { computed, nextTick, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'

import { useRecipeAuthors } from '../../../../composables/use-recipe-authors'
import { useRecipeStandings } from './recipe-standings'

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
const { nameOf, isOwn, avatarOf } = useRecipeAuthors()
const { labels } = useRecipeStandings()
const reducedMotion = usePreferredReducedMotion()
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
const own = computed(() => isOwn(props.recipe, props.view))
const signedIn = computed(() => signatures.signedIn)

/** The signature of the owner holds for the saved recipe, and the owner picks another license for it. */
const relicensing = ref(false)
const signable = computed(() => props.recipe.approved && !props.block && ['unsigned', 'changed', 'invalid'].includes(props.view.standing))
const drafting = computed(() => signedIn.value && !props.block && (signable.value || (relicensing.value && own.value)))
const nextVersion = computed(() => own.value && release.value ? release.value.version + 1 : 1)

/** The recipes that a new signature names as its sources, the direct one first. */
const sources = computed<NonNullable<Release['sources']>>(() => {
  if (!release.value)
    return []
  const origin = release.value.sources ?? []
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
const holds = computed(() => license.value !== NO_NOTICE)
const year = computed(() => (own.value ? release.value?.copyright?.year : undefined) ?? getYear(Date.now()))
const sameTerms = computed(() => props.view.standing === 'valid' && license.value === release.value?.license && (holds.value ? holder.value.trim() : undefined) === release.value?.copyright?.holder)
const ready = computed(() => license.value !== '' && (!holds.value || holder.value.trim() !== '') && !sameTerms.value && !props.dirty)

const signing = ref(false)
const failure = ref<SignFailure>()
watch([license, holder], () => failure.value = undefined)
async function submit() {
  signing.value = true
  failure.value = undefined
  const result = await signatures.sign(props.recipe, { license: license.value, copyrightHolder: holds.value ? holder.value.trim() : undefined })
  if (result.state === 'signed')
    return
  signing.value = false
  failure.value = result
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
const signer = computed(() => {
  const ownId = [...signatures.authors.values()].find(author => author.own)?.id
  if (drafting.value)
    return { id: ownId, name: auth.user?.name ?? '', ...avatarOf(undefined), edition: versionOf(nextVersion.value) }
  if (!release.value)
    return undefined
  const { author, version, issuedAt } = release.value
  const time = intlFormat(issuedAt, { dateStyle: 'long', timeStyle: 'short' }, { locale: locale.value })
  return { id: author.id, name: nameOf(author), ...avatarOf(own.value ? undefined : author), edition: `${versionOf(version)} · ${time}` }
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
  const { recipeId, author, content, issuer } = release.value
  return [
    { label: t('settings.pages.modules.memory-long-term.recipes.signature.recipe_id'), value: recipeId },
    { label: t('settings.pages.modules.memory-long-term.recipes.signature.author_id'), value: author.id },
    { label: t('settings.pages.modules.memory-long-term.recipes.signature.content_hash'), value: content, text: `${content.slice(0, 17)}…${content.slice(-8)}` },
    { label: t('settings.pages.modules.memory-long-term.recipes.signature.server'), value: hostOf(issuer) },
  ]
})

function sourceLine(source: Release | NonNullable<Release['sources']>[number]) {
  return [nameOf(source.author), licenseOf(source.license)?.label ?? source.license, source.copyright && `© ${source.copyright.year} ${source.copyright.holder}`].filter(Boolean).join(' · ')
}

/** The first pick of a license puts the thumb on it at once. Later picks slide it. */
const picked = ref(license.value !== '')
watch(license, () => requestAnimationFrame(() => picked.value = license.value !== ''))

// The name of the picked license slides between its option and the start of the row. While it slides, only this copy
// shows, and the option hides its own.
const licenseRow = useTemplateRef<HTMLElement>('licenseRow')
const licenseName = useTemplateRef<HTMLElement>('licenseName')
const actionButton = useTemplateRef<HTMLElement>('actionButton')
const sliding = ref(false)
const edgeMotion = { duration: TRANSITION_VERTICAL_DURATION, easing: TRANSITION_VERTICAL_EASING }

watch(drafting, async (now) => {
  if (reducedMotion.value === 'reduce')
    return
  void widenAction()
  const row = licenseRow.value
  if (!row || !license.value)
    return
  const optionStart = () => {
    const option = row.querySelector('[data-state=checked] span:last-child')
    return option ? option.getBoundingClientRect().left - row.getBoundingClientRect().left : 0
  }
  const from = now ? 0 : optionStart()
  sliding.value = true
  await nextTick()
  const to = now ? optionStart() : 0
  // A cancelled animation ends the slide too.
  await licenseName.value?.animate([{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], edgeMotion).finished.catch(() => {})
  sliding.value = false
}, { flush: 'pre' })

/** The action button moves its left edge when its label changes. Its right edge stays. */
async function widenAction() {
  const element = actionButton.value
  if (!element)
    return
  const from = element.offsetWidth
  await nextTick()
  if (element.offsetWidth === from)
    return
  element.style.overflow = 'hidden'
  await element.animate([{ width: `${from}px` }, { width: `${element.offsetWidth}px` }], edgeMotion).finished.catch(() => {})
  element.style.overflow = ''
}

const FADE = {
  enterActiveClass: 'transition-opacity duration-150 ease-linear motion-reduce:transition-none',
  enterFromClass: 'opacity-0',
  leaveActiveClass: 'transition-opacity duration-150 ease-linear motion-reduce:transition-none',
  leaveToClass: 'opacity-0',
}
/** The new color covers the old one, which leaves only after the new one is opaque. */
const TINT = {
  enterActiveClass: 'transition-opacity duration-250 ease-linear motion-reduce:transition-none',
  enterFromClass: 'opacity-0',
  leaveActiveClass: '-z-1 transition-[z-index] duration-250 motion-reduce:transition-none',
}
/** Two states of one place lie on each other while one fades into the other. */
const STACK = 'grid [&>*]:[grid-area:1/1]'
const LABEL = 'm-0 text-xs font-normal text-neutral-500 dark:text-neutral-400'
</script>

<template>
  <!-- A wide page shows the verdict beside the terms. A narrow one shows them in one column. -->
  <article :class="['flex flex-wrap', 'overflow-hidden rounded-2xl', 'bg-neutral-100 dark:bg-neutral-800']">
    <header :class="['relative isolate overflow-hidden', 'flex-[2_1_17rem] p-5', 'flex flex-col justify-between gap-7']">
      <Transition v-bind="TINT">
        <div
          :key="verdict.tone"
          :class="['pointer-events-none absolute inset-0 overflow-hidden -z-1', 'bg-white bg-gradient-to-br dark:bg-neutral-900', TONE_CLASSES[verdict.tone].fill]"
          aria-hidden="true"
        >
          <span :class="[cardWatermarkClasses, 'text-[148px]!', TONE_CLASSES[verdict.tone].icon]" />
        </div>
      </Transition>

      <div :class="[STACK]" role="status">
        <Transition v-bind="FADE">
          <div :key="`${verdict.title}\n${verdict.text}`" :class="['flex flex-col gap-2']">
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
        </Transition>
      </div>

      <div v-if="signer || asksSignIn" :class="['min-h-10 flex items-center gap-3']">
        <template v-if="signer">
          <Avatar :key="signer.seed" :src="signer.src" :seed="signer.seed" :class="['size-10 shrink-0 rounded-full']" />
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
                  'grid size-6 shrink-0 place-items-center rounded-md', 'text-neutral-600 dark:text-neutral-300',
                  'transition-colors duration-150 hover:bg-black/8 dark:hover:bg-white/12',
                  'outline-none focus-visible:outline-2 focus-visible:outline-primary-400',
                ]"
              >
                <span :class="['i-mingcute:edit-2-line', 'text-sm']" aria-hidden="true" />
              </RouterLink>
            </span>
            <span :class="['truncate', 'text-xs', 'text-neutral-600 dark:text-neutral-300']">{{ signer.edition }}</span>
          </div>
        </template>
        <Button v-if="asksSignIn" variant="primary" :label="t('settings.pages.modules.memory-long-term.recipes.signature.sign_in')" :class="['shrink-0', signer ? '' : 'ms-auto']" @click="auth.requestLogin()" />
      </div>
    </header>

    <div v-if="terms" :class="['min-w-0 flex-[3_1_20rem] p-5', 'flex flex-col']">
      <div :class="['flex flex-col gap-4']">
        <section :class="['flex flex-col gap-1']">
          <h3 :class="[LABEL]">
            {{ t('settings.pages.modules.memory-long-term.recipes.signature.license') }}
          </h3>
          <div ref="licenseRow" :class="['relative max-w-xl min-h-9 items-center', STACK, sliding ? '[&_[data-state=checked]_span]:opacity-0' : '']">
            <div v-if="terms.license && (!drafting || sliding)" :class="['relative z-1 flex flex-wrap items-baseline gap-x-2', 'text-sm font-medium', drafting ? 'pointer-events-none' : '']">
              <span ref="licenseName">{{ licenseOf(terms.license)?.label ?? terms.license }}</span>
              <a
                v-if="!drafting && LICENSE_URLS[terms.license]"
                :href="LICENSE_URLS[terms.license]"
                target="_blank"
                rel="noreferrer"
                :title="t('settings.pages.modules.memory-long-term.recipes.signature.license_open')"
                :class="[
                  'rounded', 'font-mono text-xs font-normal no-underline', 'text-neutral-500 dark:text-neutral-400',
                  'transition-[color,opacity] duration-150 ease-linear hover:text-neutral-800 dark:hover:text-neutral-100', sliding ? 'opacity-0' : '',
                  'outline-none focus-visible:outline-2 focus-visible:outline-primary-400',
                ]"
              >{{ terms.license }}</a>
            </div>
            <Transition v-bind="FADE">
              <SelectTab
                v-if="drafting"
                v-model="license"
                tab-space="compact"
                :options="licenses"
                :aria-label="t('settings.pages.modules.memory-long-term.recipes.signature.license')"
                :class="['bg-white! dark:bg-neutral-900! shadow-sm!', '[&_[role=radio]]:min-w-0 [&_[role=radio]]:px-2! [&_[role=radio]]:py-2! lt-sm:[&_[role=radio]]:px-1! lt-sm:[&_[role=radio]]:text-xs!', picked ? '' : 'before:transition-none!']"
              />
            </Transition>
          </div>
          <p v-if="!terms.license || licenseOf(terms.license)" :class="['m-0', 'text-xs leading-relaxed', 'text-neutral-600 dark:text-neutral-300']">
            {{ licenseOf(terms.license)?.description ?? t('settings.pages.modules.memory-long-term.recipes.signature.license_hint') }}
          </p>
        </section>

        <TransitionVertical :duration="edgeDuration">
          <div v-if="terms.notice" :class="['-mt-4']">
            <section :class="['flex flex-col gap-1 pt-4']">
              <h3 :class="[LABEL]">
                {{ t('settings.pages.modules.memory-long-term.recipes.signature.copyright') }}
              </h3>
              <!-- The text stays in its place. The field fades in over it. -->
              <div :class="['relative h-9 max-w-xl flex items-center', 'text-sm font-medium']">
                <span :class="['shrink-0']">©&nbsp;{{ drafting ? year : release?.copyright?.year }}</span>
                <span :class="['relative min-w-0 flex-1 items-center', STACK]">
                  <span :class="['truncate pl-2.5']" :aria-hidden="drafting">{{ drafting ? holder : release?.copyright?.holder }}</span>
                  <Transition v-bind="FADE">
                    <Input v-if="drafting" v-model="holder" :aria-label="t('settings.pages.modules.memory-long-term.recipes.signature.copyright_holder')" :class="['font-medium', 'bg-white! dark:bg-neutral-900!']" />
                  </Transition>
                </span>
              </div>
            </section>
          </div>
        </TransitionVertical>

        <section v-if="sources.length" :class="['flex flex-col gap-2']">
          <h3 :class="[LABEL]">
            {{ t('settings.pages.modules.memory-long-term.recipes.signature.sources') }}
          </h3>
          <!-- The direct source comes first, and the origin comes last. -->
          <ol :class="['m-0 list-none p-0']">
            <li v-for="(source, index) in sources" :key="`${source.recipeId}:${source.version}`" :class="['flex gap-3']">
              <span :class="['flex flex-col items-center']" aria-hidden="true">
                <Avatar v-bind="avatarOf(signatures.authors.get(source.author.id)?.own ? undefined : source.author)" :class="['size-7 shrink-0 rounded-full']" />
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

      <!-- "Sign" and "Change the license" are one button. Its right edge stays, and its left edge moves. -->
      <div v-if="drafting || (signedIn && !block && own && view.standing === 'valid')" :class="['mt-5 flex items-center justify-end gap-2']">
        <p v-if="drafting && dirty" :class="[LABEL, 'mr-auto!']">
          {{ t('settings.pages.modules.memory-long-term.recipes.signature.unsaved') }}
        </p>
        <Transition v-bind="FADE">
          <Button v-if="relicensing" :label="t('settings.pages.modules.memory-long-term.recipes.cancel')" :disabled="signing" @click="cancel" />
        </Transition>
        <div ref="actionButton" :class="['shrink-0 rounded-lg']">
          <Button
            :variant="drafting ? 'primary' : 'secondary'"
            :label="drafting ? t('settings.pages.modules.memory-long-term.recipes.signature.sign') : t('settings.pages.modules.memory-long-term.recipes.signature.license_change')"
            :disabled="drafting && !ready"
            :loading="signing"
            :class="['w-full whitespace-nowrap']"
            @click="drafting ? submit() : relicensing = true"
          />
        </div>
      </div>

      <TransitionVertical :duration="edgeDuration">
        <div v-if="failure">
          <div :class="['pt-4']">
            <Alert v-if="failure.state === 'failed'" tone="warning" live="polite">
              {{ t('settings.pages.modules.memory-long-term.recipes.signature.failed') }}
            </Alert>
            <Alert
              v-else
              :tone="failure.state === 'revoked' ? 'danger' : 'warning'"
              :title="failure.state === 'revoked' ? t('settings.pages.modules.memory-long-term.recipes.signature.standings.blocked') : t('settings.pages.modules.memory-long-term.recipes.signature.taken_down')"
              live="polite"
            >
              {{ t('settings.pages.modules.memory-long-term.recipes.signature.reason', { reason: failure.reason, id: failure.caseId }) }}
            </Alert>
          </div>
        </div>
      </TransitionVertical>

      <TransitionVertical :duration="edgeDuration">
        <div v-if="details.length">
          <dl :class="['m-0 pt-5', 'grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5', 'text-[11px] leading-5', 'text-neutral-500 dark:text-neutral-400']">
            <template v-for="detail in details" :key="detail.label">
              <dt>{{ detail.label }}</dt>
              <dd :class="['m-0 font-mono']">
                <CopyableLabel :value="detail.value">
                  {{ detail.text ?? detail.value }}
                </CopyableLabel>
              </dd>
            </template>
          </dl>
        </div>
      </TransitionVertical>
    </div>
  </article>
</template>
