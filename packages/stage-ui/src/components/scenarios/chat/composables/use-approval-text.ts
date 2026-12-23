import type { ApprovalParam, ApprovalText } from '../../../../tools/approval'

import { hasMetadataTranslation, translateMetadata } from '@proj-airi/i18n'
import { intlFormat, parseISO } from 'date-fns'
import { useI18n } from 'vue-i18n'

/**
 * Translates the texts of an approval request in the current locale.
 *
 * Use when:
 * - An approval card shows a request. The tool sends i18n keys and params, so the card in the history follows the
 *   locale too.
 *
 * Returns:
 * - `paramOf`, which formats one param, such as a date, in the current locale.
 * - `textOf`, which returns a plain string as it is. A text whose key is in no locale file returns an empty string, so a
 *   card in the history never shows a raw key.
 */
export function useApprovalText() {
  const { t, te, locale } = useI18n()

  function paramOf(param: ApprovalParam): string | number {
    if (typeof param === 'string' || typeof param === 'number')
      return param
    if ('date' in param)
      return intlFormat(typeof param.date === 'string' ? parseISO(param.date) : param.date, { dateStyle: 'medium' }, { locale: locale.value })
    if ('time' in param)
      return intlFormat(typeof param.time === 'string' ? parseISO(param.time) : param.time, { timeStyle: 'short' }, { locale: locale.value })
    if ('list' in param)
      return new Intl.ListFormat(locale.value, { type: 'conjunction', style: 'narrow' }).format(param.list)
    return textOf(param)
  }

  function textOf(value: string | ApprovalText): string {
    if (typeof value === 'string')
      return value
    if (!hasMetadataTranslation(te, value.textKey))
      return ''
    return translateMetadata(t, value.textKey, Object.fromEntries(Object.entries(value.params ?? {}).map(([name, param]) => [name, paramOf(param)])))
  }

  return { textOf, paramOf }
}
