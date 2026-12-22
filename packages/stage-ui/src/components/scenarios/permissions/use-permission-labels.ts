import { useI18n } from 'vue-i18n'

export function usePermissionLabels() {
  const { t } = useI18n()

  const permissionOn = {
    'microphone': () => t('settings.dialogs.onboarding.permissions.flow.microphone.on'),
    'accessibility': () => t('settings.dialogs.onboarding.permissions.flow.accessibility.on'),
    'push-to-talk': () => t('settings.dialogs.onboarding.permissions.flow.push-to-talk.on'),
    'screen-recording': () => t('settings.dialogs.onboarding.permissions.flow.screen-recording.on'),
    'notifications': () => t('settings.dialogs.onboarding.permissions.flow.notifications.on'),
  }

  const permissionOff = {
    'microphone': () => t('settings.dialogs.onboarding.permissions.flow.microphone.off'),
    'accessibility': () => t('settings.dialogs.onboarding.permissions.flow.accessibility.off'),
    'push-to-talk': () => t('settings.dialogs.onboarding.permissions.flow.push-to-talk.off'),
    'screen-recording': () => t('settings.dialogs.onboarding.permissions.flow.screen-recording.off'),
    'notifications': () => t('settings.dialogs.onboarding.permissions.flow.notifications.off'),
  }

  return { permissionOn, permissionOff }
}
