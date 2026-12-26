import { useI18n } from 'vue-i18n'

/** The copy of the computer use cards. */
export function useComputerUseLabels() {
  const { t, te, locale } = useI18n()

  // AUV can add states, paths, and other names. A name without words here shows as AUV writes it.
  function label(group: string, value: string) {
    switch (`${group}.${value}`) {
      case 'buttons.left': return te('tamagotchi.stage.computer-use-tool-call.buttons.left') ? t('tamagotchi.stage.computer-use-tool-call.buttons.left') : value
      case 'buttons.right': return te('tamagotchi.stage.computer-use-tool-call.buttons.right') ? t('tamagotchi.stage.computer-use-tool-call.buttons.right') : value
      case 'buttons.middle': return te('tamagotchi.stage.computer-use-tool-call.buttons.middle') ? t('tamagotchi.stage.computer-use-tool-call.buttons.middle') : value
      case 'clicks.single': return te('tamagotchi.stage.computer-use-tool-call.clicks.single') ? t('tamagotchi.stage.computer-use-tool-call.clicks.single') : value
      case 'clicks.double': return te('tamagotchi.stage.computer-use-tool-call.clicks.double') ? t('tamagotchi.stage.computer-use-tool-call.clicks.double') : value
      case 'disturbances.none': return te('tamagotchi.stage.computer-use-tool-call.disturbances.none') ? t('tamagotchi.stage.computer-use-tool-call.disturbances.none') : value
      case 'disturbances.temporary': return te('tamagotchi.stage.computer-use-tool-call.disturbances.temporary') ? t('tamagotchi.stage.computer-use-tool-call.disturbances.temporary') : value
      case 'disturbances.foreground': return te('tamagotchi.stage.computer-use-tool-call.disturbances.foreground') ? t('tamagotchi.stage.computer-use-tool-call.disturbances.foreground') : value
      case 'disturbances.unknown': return te('tamagotchi.stage.computer-use-tool-call.disturbances.unknown') ? t('tamagotchi.stage.computer-use-tool-call.disturbances.unknown') : value
      case 'media.commands.play': return te('tamagotchi.stage.computer-use-tool-call.media.commands.play') ? t('tamagotchi.stage.computer-use-tool-call.media.commands.play') : value
      case 'media.commands.pause': return te('tamagotchi.stage.computer-use-tool-call.media.commands.pause') ? t('tamagotchi.stage.computer-use-tool-call.media.commands.pause') : value
      case 'media.commands.toggle': return te('tamagotchi.stage.computer-use-tool-call.media.commands.toggle') ? t('tamagotchi.stage.computer-use-tool-call.media.commands.toggle') : value
      case 'media.commands.next': return te('tamagotchi.stage.computer-use-tool-call.media.commands.next') ? t('tamagotchi.stage.computer-use-tool-call.media.commands.next') : value
      case 'media.commands.previous': return te('tamagotchi.stage.computer-use-tool-call.media.commands.previous') ? t('tamagotchi.stage.computer-use-tool-call.media.commands.previous') : value
      case 'paths.foreground_system_events': return te('tamagotchi.stage.computer-use-tool-call.paths.foreground_system_events') ? t('tamagotchi.stage.computer-use-tool-call.paths.foreground_system_events') : value
      case 'paths.window_targeted_keyboard': return te('tamagotchi.stage.computer-use-tool-call.paths.window_targeted_keyboard') ? t('tamagotchi.stage.computer-use-tool-call.paths.window_targeted_keyboard') : value
      case 'paths.ax_focus': return te('tamagotchi.stage.computer-use-tool-call.paths.ax_focus') ? t('tamagotchi.stage.computer-use-tool-call.paths.ax_focus') : value
      case 'permissions.names.screen_recording': return te('tamagotchi.stage.computer-use-tool-call.permissions.names.screen_recording') ? t('tamagotchi.stage.computer-use-tool-call.permissions.names.screen_recording') : value
      case 'permissions.names.screen_capture_kit': return te('tamagotchi.stage.computer-use-tool-call.permissions.names.screen_capture_kit') ? t('tamagotchi.stage.computer-use-tool-call.permissions.names.screen_capture_kit') : value
      case 'permissions.names.accessibility': return te('tamagotchi.stage.computer-use-tool-call.permissions.names.accessibility') ? t('tamagotchi.stage.computer-use-tool-call.permissions.names.accessibility') : value
      case 'permissions.names.automation_to_system_events': return te('tamagotchi.stage.computer-use-tool-call.permissions.names.automation_to_system_events') ? t('tamagotchi.stage.computer-use-tool-call.permissions.names.automation_to_system_events') : value
      case 'permissions.states.granted': return te('tamagotchi.stage.computer-use-tool-call.permissions.states.granted') ? t('tamagotchi.stage.computer-use-tool-call.permissions.states.granted') : value
      case 'permissions.states.missing': return te('tamagotchi.stage.computer-use-tool-call.permissions.states.missing') ? t('tamagotchi.stage.computer-use-tool-call.permissions.states.missing') : value
      case 'permissions.states.denied': return te('tamagotchi.stage.computer-use-tool-call.permissions.states.denied') ? t('tamagotchi.stage.computer-use-tool-call.permissions.states.denied') : value
      case 'permissions.states.unknown': return te('tamagotchi.stage.computer-use-tool-call.permissions.states.unknown') ? t('tamagotchi.stage.computer-use-tool-call.permissions.states.unknown') : value
      case 'relative.screen': return te('tamagotchi.stage.computer-use-tool-call.relative.screen') ? t('tamagotchi.stage.computer-use-tool-call.relative.screen') : value
      case 'relative.window': return te('tamagotchi.stage.computer-use-tool-call.relative.window') ? t('tamagotchi.stage.computer-use-tool-call.relative.window') : value
      case 'relative.display': return te('tamagotchi.stage.computer-use-tool-call.relative.display') ? t('tamagotchi.stage.computer-use-tool-call.relative.display') : value
      case 'status.completed': return te('tamagotchi.stage.computer-use-tool-call.status.completed') ? t('tamagotchi.stage.computer-use-tool-call.status.completed') : value
      case 'status.failed': return te('tamagotchi.stage.computer-use-tool-call.status.failed') ? t('tamagotchi.stage.computer-use-tool-call.status.failed') : value
      default: return value
    }
  }

  return { t, locale, label }
}
