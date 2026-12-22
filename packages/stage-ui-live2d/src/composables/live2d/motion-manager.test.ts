import type { Live2DBreathControlState } from '../../stores/motion-control'
import type { MotionManagerPluginContext, PixiLive2DInternalModel } from './motion-manager'

import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { neutralLive2DMotionControlPose } from '../../stores/motion-control'
import { createBeatSyncController } from './beat-sync'
import { createLive2DFocusBias } from './focus-bias'
import { createLive2DMotionSpring } from './motion-control-spring'
import {
  disableLive2DSdkBreath,
  useMotionUpdatePluginAutoEyeBlink,
  useMotionUpdatePluginBreathControl,
  useMotionUpdatePluginIdleDisable,
  useMotionUpdatePluginLightSquint,
  useMotionUpdatePluginManualControl,
  useMotionUpdatePluginsBeatSync,
  useMotionUpdatePluginsLipSync,
  useMotionUpdatePluginTouchReaction,
} from './motion-manager'

vi.mock('./animation', () => ({
  useLive2DIdleEyeFocus: () => ({ update: vi.fn() }),
}))

function createModel(initialValues: Record<string, number> = {}) {
  const values = new Map(Object.entries(initialValues))
  return {
    getParameterValueById: vi.fn((id: string) => values.get(id) ?? 1),
    setParameterValueById: vi.fn((id: string, value: number) => {
      values.set(id, value)
    }),
    addParameterValueById: vi.fn((id: string, value: number) => {
      values.set(id, (values.get(id) ?? 0) + value)
    }),
    values,
  }
}

function createContext(overrides: Partial<MotionManagerPluginContext> = {}): MotionManagerPluginContext {
  const model = createModel({
    ParamEyeLOpen: 1,
    ParamEyeROpen: 1,
  })
  const context = {
    model,
    now: 1000,
    timeDelta: 16,
    internalModel: {
      eyeBlink: {
        updateParameters: vi.fn((targetModel: typeof model) => {
          targetModel.setParameterValueById('ParamEyeLOpen', 0.5)
          targetModel.setParameterValueById('ParamEyeROpen', 0.25)
        }),
      },
      coreModel: model,
    } as unknown as PixiLive2DInternalModel,
    motionManager: {
      stopAllMotions: vi.fn(),
      state: { currentGroup: undefined },
      groups: { idle: 'Idle' },
    } as unknown as PixiLive2DInternalModel['motionManager'],
    modelParameters: ref({
      leftEyeOpen: 1,
      rightEyeOpen: 1,
    }),
    live2dEyeTrackingEnabled: ref(false),
    live2dEyeFocusSourceActive: ref(false),
    live2dIdleAnimationEnabled: ref(true),
    live2dForceIdleEyeAnimation: ref(false),
    live2dAutoBlinkEnabled: ref(true),
    live2dForceAutoBlinkEnabled: ref(false),
    isIdleMotion: true,
    handled: false as boolean,
    markHandled: vi.fn(() => {
      context.handled = true
    }),
  }

  return Object.assign(context, overrides) as unknown as MotionManagerPluginContext
}

describe('live2d motion manager plugins', () => {
  it('applies and smooths both speech parameters across active and silent speech frames', () => {
    const context = createContext({ timeDelta: 0.016 })
    const mouthOpen = ref(0.6)
    const mouthForm = ref(-0.8)
    const { restoreBase, layer } = useMotionUpdatePluginsLipSync(() => ({ mouthOpen: mouthOpen.value, mouthForm: mouthForm.value }), ref(true))

    restoreBase(context.model)
    layer(context)
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBe(0.6)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBe(-0.8)

    mouthOpen.value = 0
    mouthForm.value = 0
    restoreBase(context.model)
    layer(context)
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBeGreaterThan(0.1)
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBeLessThan(0.3)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBeLessThan(-0.2)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBeGreaterThan(-0.5)

    for (let i = 0; i < 8; i++) {
      restoreBase(context.model)
      layer(context)
    }
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBeCloseTo(0, 2)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBeCloseTo(0, 2)
  })

  it('closes the jaw on the release boundary and blends form to the current motion', () => {
    const context = createContext({ timeDelta: 0.1 })
    const speaking = ref(true)
    const { restoreBase, layer } = useMotionUpdatePluginsLipSync(() => ({ mouthOpen: 0.6, mouthForm: -0.8 }), speaking)
    restoreBase(context.model)
    layer(context)

    speaking.value = false
    restoreBase(context.model)
    context.model.setParameterValueById('ParamMouthOpenY', 0.2)
    context.model.setParameterValueById('ParamMouthForm', 0.4)
    layer(context)
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBeCloseTo(0.3)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBeCloseTo(-0.2)

    restoreBase(context.model)
    context.model.setParameterValueById('ParamMouthOpenY', 0.3)
    context.model.setParameterValueById('ParamMouthForm', 0.6)
    layer(context)
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBe(0)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBeCloseTo(0.6)

    restoreBase(context.model)
    context.model.setParameterValueById('ParamMouthForm', -0.25)
    vi.mocked(context.model.setParameterValueById).mockClear()
    layer(context)
    expect(context.model.setParameterValueById).toHaveBeenCalledExactlyOnceWith('ParamMouthOpenY', 0)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBe(-0.25)

    for (let i = 0; i < 4; i++) {
      restoreBase(context.model)
      layer(context)
    }
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBe(0)

    restoreBase(context.model)
    layer(context)
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBe(0.3)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBe(-0.25)
  })

  it('continues from the rendered mouth when speech returns during release', () => {
    const context = createContext({ timeDelta: 0.016 })
    const speaking = ref(true)
    const sample = vi.fn(() => ({ mouthOpen: 0.6, mouthForm: -0.8 }))
    const { restoreBase, layer } = useMotionUpdatePluginsLipSync(sample, speaking)
    layer(context)

    speaking.value = false
    restoreBase(context.model)
    layer({ ...context, timeDelta: 0.1 })
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBeCloseTo(0.3)
    expect(sample).toHaveBeenCalledOnce()

    speaking.value = true
    restoreBase(context.model)
    layer(context)
    const open = context.model.getParameterValueById('ParamMouthOpenY')
    expect(open).toBeGreaterThan(0.3)
    expect(open).toBeLessThan(0.6)
  })

  it('restores the resting mouth form when Cubism clamps the speech parameter', () => {
    const f32Values = new Map<string, number>([
      ['ParamMouthOpenY', 0],
      ['ParamMouthForm', Math.fround(0.3)],
    ])
    const context = createContext({ timeDelta: 0.016 })
    context.model.getParameterValueById = vi.fn((id: string) => f32Values.get(id) ?? 0)
    context.model.setParameterValueById = vi.fn((id: string, value: number) => {
      // Cubism clamps each parameter to the model's range before it stores the value.
      const minimum = id === 'ParamMouthForm' ? -0.5 : 0
      f32Values.set(id, Math.fround(Math.max(minimum, Math.min(1, value))))
    })

    const mouthForm = ref(-0.8)
    const speaking = ref(true)
    const { restoreBase, layer } = useMotionUpdatePluginsLipSync(() => ({ mouthOpen: 0.6, mouthForm: mouthForm.value }), speaking)

    restoreBase(context.model)
    layer(context)
    mouthForm.value = -0.7
    restoreBase(context.model)
    layer(context)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBe(-0.5)

    speaking.value = false
    context.timeDelta = 0.1
    restoreBase(context.model)
    layer(context)
    const midRelease = context.model.getParameterValueById('ParamMouthForm')
    expect(midRelease).toBeGreaterThan(-0.6)
    expect(midRelease).toBeLessThan(0.3)

    restoreBase(context.model)
    layer(context)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBeCloseTo(0.3)

    for (let i = 0; i < 6; i++) {
      restoreBase(context.model)
      layer(context)
    }
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBe(0)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBeCloseTo(0.3)
  })

  it.each([0.55, -0.8])('restores the motion mouth form %f written during speech', (motionForm) => {
    const context = createContext({ timeDelta: 0.1 })
    context.model.setParameterValueById('ParamMouthForm', 0.3)

    const speaking = ref(true)
    const { restoreBase, layer } = useMotionUpdatePluginsLipSync(() => ({ mouthOpen: 0.6, mouthForm: -0.8 }), speaking)

    restoreBase(context.model)
    layer(context)
    restoreBase(context.model)
    context.model.setParameterValueById('ParamMouthForm', motionForm)
    layer(context)

    speaking.value = false
    restoreBase(context.model)
    layer(context)
    restoreBase(context.model)
    layer(context)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBeCloseTo(motionForm)
  })

  it('keeps mouth settings written between frames during speech', () => {
    const context = createContext({ timeDelta: 0.2 })
    const speaking = ref(true)
    const { restoreBase, layer } = useMotionUpdatePluginsLipSync(() => ({ mouthOpen: 0.6, mouthForm: -0.8 }), speaking)
    layer(context)

    restoreBase(context.model)
    context.model.setParameterValueById('ParamMouthOpenY', 0.7)
    context.model.setParameterValueById('ParamMouthForm', 0.25)

    restoreBase(context.model)
    layer(context)
    speaking.value = false
    restoreBase(context.model)
    layer(context)
    expect(context.model.getParameterValueById('ParamMouthOpenY')).toBe(0)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBe(0.25)
  })

  it('keeps SDK breath from changing AIRI-owned idle parameters', () => {
    const updateParameters = vi.fn()
    const internalModel = {
      breath: { updateParameters },
    }

    // ROOT CAUSE:
    //
    // CubismBreath added periodic head, body, and breath offsets after AIRI's
    // final motion plugins. These late writes made a controlled pose wiggle.
    //
    // We fixed this by removing the SDK breath owner during model setup.
    disableLive2DSdkBreath(internalModel)

    // The SDK runs this optional breath pass after the motion manager.
    internalModel.breath?.updateParameters()

    expect(updateParameters).not.toHaveBeenCalled()
  })

  it('applies manual breath after motion and restores the configured value on release', () => {
    const context = createContext({
      modelParameters: ref({
        breath: 0.2,
        leftEyeOpen: 1,
        rightEyeOpen: 1,
      }),
    })
    const breathControl = ref<Live2DBreathControlState>({
      active: true,
      ownerId: 'motion-devtool',
      startedAtMs: 1_000,
      options: {
        cycleSeconds: 4,
        exhaleDwellSeconds: 0,
        minimum: 0.1,
        maximum: 0.7,
        inhaleRatio: 0.25,
      },
    })
    const plugin = useMotionUpdatePluginBreathControl(breathControl, () => 2_000)

    plugin(context)

    expect(context.model.setParameterValueById).toHaveBeenLastCalledWith('ParamBreath', 0.7)

    breathControl.value = {
      ...breathControl.value,
      active: false,
      ownerId: null,
    }
    plugin(context)

    expect(context.model.setParameterValueById).toHaveBeenLastCalledWith('ParamBreath', 0.2)
  })

  /**
   * @example
   * expect(idleEyeFocus.update).toHaveBeenCalled()
   */
  it('keeps idle eye focus alive when idle motion is disabled', () => {
    const idleEyeFocus = { update: vi.fn() }
    const context = createContext({
      live2dIdleAnimationEnabled: ref(false),
      live2dForceIdleEyeAnimation: ref(true),
    })

    useMotionUpdatePluginIdleDisable(idleEyeFocus)(context)

    expect(idleEyeFocus.update).toHaveBeenCalledWith(context.internalModel, context.now)
  })

  /**
   * @example
   * expect(idleEyeFocus.update).not.toHaveBeenCalled()
   */
  it('lets mouse tracking own focus while a tracking source is active', () => {
    const idleEyeFocus = { update: vi.fn() }
    const context = createContext({
      live2dEyeTrackingEnabled: ref(true),
      live2dEyeFocusSourceActive: ref(true),
      live2dIdleAnimationEnabled: ref(false),
      live2dForceIdleEyeAnimation: ref(true),
    })

    useMotionUpdatePluginIdleDisable(idleEyeFocus)(context)

    expect(idleEyeFocus.update).not.toHaveBeenCalled()
  })

  /**
   * @example
   * expect(context.internalModel.eyeBlink?.updateParameters).toHaveBeenCalled()
   */
  it('uses the model built-in blink when auto blink is enabled and force blink is disabled', () => {
    const context = createContext({
      live2dAutoBlinkEnabled: ref(true),
      live2dForceAutoBlinkEnabled: ref(false),
    })

    useMotionUpdatePluginAutoEyeBlink(ref(false))(context)

    expect(context.internalModel.eyeBlink?.updateParameters).toHaveBeenCalled()
    expect(context.model.setParameterValueById).toHaveBeenCalledWith('ParamEyeLOpen', 0.5)
    expect(context.model.setParameterValueById).toHaveBeenCalledWith('ParamEyeROpen', 0.25)
    expect(context.handled).toBe(true)
  })

  /**
   * @example
   * expect(context.internalModel.eyeBlink?.updateParameters).not.toHaveBeenCalled()
   */
  it('does not call the model built-in blink when force blink is enabled', () => {
    const context = createContext({
      live2dAutoBlinkEnabled: ref(true),
      live2dForceAutoBlinkEnabled: ref(true),
      timeDelta: 4000,
    })

    useMotionUpdatePluginAutoEyeBlink(ref(false))(context)

    expect(context.internalModel.eyeBlink?.updateParameters).not.toHaveBeenCalled()
    expect(context.handled).toBe(true)
  })

  it('applies force blink after the SDK handles an idle-motion frame', () => {
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0)
    const context = createContext({
      live2dAutoBlinkEnabled: ref(true),
      live2dForceAutoBlinkEnabled: ref(true),
      timeDelta: 4,
      handled: true,
    })
    const plugin = useMotionUpdatePluginAutoEyeBlink(ref(false))

    // ROOT CAUSE:
    //
    // The SDK marks normal idle-motion frames as handled. The final blink
    // plug-in returned on handled frames, so force mode never advanced.
    //
    // We fixed this by letting force mode run after an SDK-handled frame.
    plugin(context)
    context.timeDelta = 0.075
    plugin(context)

    expect(context.model.getParameterValueById('ParamEyeLOpen')).toBe(0)
    expect(context.model.getParameterValueById('ParamEyeROpen')).toBe(0)

    randomSpy.mockRestore()
  })

  /**
   * @example
   * expect(context.model.getParameterValueById('ParamEyeLOpen')).toBeLessThan(1)
   */
  it('opens force blink over a randomized 150ms to 300ms duration', () => {
    const randomSpy = vi.spyOn(Math, 'random')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0.5)

    const context = createContext({
      live2dAutoBlinkEnabled: ref(true),
      live2dForceAutoBlinkEnabled: ref(true),
      timeDelta: 3,
    })
    const plugin = useMotionUpdatePluginAutoEyeBlink(ref(false))

    // ROOT CAUSE:
    //
    // Force blink previously reopened at one fixed speed.
    // That made closed eyes feel either too quick or too slow depending on
    // the model's eye-open parameter range.
    //
    // We fixed this by randomizing each opening phase between 150ms and 300ms.
    plugin(context)
    context.timeDelta = 0.075
    context.handled = false
    plugin(context)
    context.timeDelta = 0.15
    context.handled = false
    plugin(context)

    expect(context.model.getParameterValueById('ParamEyeLOpen')).toBeCloseTo(4 / 9)
    expect(context.model.getParameterValueById('ParamEyeROpen')).toBeCloseTo(4 / 9)

    context.timeDelta = 0.075
    context.handled = false
    plugin(context)

    expect(context.model.getParameterValueById('ParamEyeLOpen')).toBe(1)
    expect(context.model.getParameterValueById('ParamEyeROpen')).toBe(1)

    randomSpy.mockRestore()
  })

  it('springs eye, head, and body parameters toward the manual target', () => {
    const context = createContext({ timeDelta: 1 / 60 })
    const spring = createLive2DMotionSpring()

    const plugin = useMotionUpdatePluginManualControl(ref({
      active: true,
      ownerId: 'motion-devtool',
      pose: {
        ...neutralLive2DMotionControlPose,
        eyeX: 0.25,
        eyeY: -0.5,
        headX: 0.5,
        headY: -0.25,
        headZ: -0.75,
        bodyX: -0.5,
        bodyY: 0.75,
        bodyZ: 1,
        mouthForm: -0.25,
      },
      dynamics: { follow: 0.6, inertia: 0.35 },
    }), spring)

    plugin(context)

    const firstAngleX = context.model.getParameterValueById('ParamAngleX')
    expect(firstAngleX).toBeGreaterThan(0)
    expect(firstAngleX).toBeLessThan(15)

    for (let frame = 0; frame < 300; frame += 1)
      plugin(context)

    expect(context.model.getParameterValueById('ParamEyeBallX')).toBeCloseTo(0.25)
    expect(context.model.getParameterValueById('ParamEyeBallY')).toBeCloseTo(-0.5)
    expect(context.model.getParameterValueById('ParamAngleX')).toBeCloseTo(15)
    expect(context.model.getParameterValueById('ParamAngleY')).toBeCloseTo(-7.5)
    expect(context.model.getParameterValueById('ParamAngleZ')).toBeCloseTo(-22.5)
    expect(context.model.getParameterValueById('ParamBodyAngleX')).toBeCloseTo(-5)
    expect(context.model.getParameterValueById('ParamBodyAngleY')).toBeCloseTo(7.5)
    expect(context.model.getParameterValueById('ParamBodyAngleZ')).toBeCloseTo(10)
    expect(context.model.getParameterValueById('ParamMouthForm')).toBeCloseTo(-0.25)
  })

  it('biases a manual pose toward the focus target and back after it goes away', () => {
    const context = createContext({ timeDelta: 1 / 60 })
    const target = ref<{ x: number, y: number }>()
    const plugin = useMotionUpdatePluginManualControl(ref({
      active: true,
      ownerId: 'magic',
      pose: neutralLive2DMotionControlPose,
      dynamics: { follow: 1, inertia: 0.6 },
    }), createLive2DMotionSpring(), {
      controller: createLive2DFocusBias({ headGain: 0.5, bodyGain: 0, fadeSeconds: 0.1, followSeconds: 0.05 }),
      target: () => target.value,
    })

    target.value = { x: 1, y: 0 }
    for (let frame = 0; frame < 240; frame += 1)
      plugin(context)
    expect(context.model.getParameterValueById('ParamAngleX')).toBeCloseTo(15, 0)
    expect(context.model.getParameterValueById('ParamEyeBallX')).toBeCloseTo(0.5, 1)

    target.value = undefined
    for (let frame = 0; frame < 240; frame += 1)
      plugin(context)
    expect(context.model.getParameterValueById('ParamAngleX')).toBeCloseTo(0, 0)
  })

  it('leaves motion parameters unchanged after manual control is released', () => {
    const context = createContext()

    useMotionUpdatePluginManualControl(ref({
      active: false,
      ownerId: null,
      pose: neutralLive2DMotionControlPose,
      dynamics: { follow: 0.6, inertia: 0.35 },
    }), createLive2DMotionSpring())(context)

    expect(context.model.setParameterValueById).not.toHaveBeenCalled()
  })
})

describe('beat sync plugins', () => {
  const frameSeconds = 1 / 60

  /** A sway controller around zero base angles, primed at 10 s and hit by a beat at 10.5 s. */
  function createBeatingController() {
    const clock = { ms: 10_000 }
    const controller = createBeatSyncController({
      baseAngles: () => ({ x: 0, y: 0, z: 0 }),
      initialStyle: 'sway-sine',
      now: () => clock.ms,
    })
    controller.scheduleBeat()
    clock.ms = 10_500
    controller.scheduleBeat()
    return { clock, controller }
  }

  it('follows a beat between frames although the frames count time in seconds', () => {
    // ROOT CAUSE:
    //
    // Beats used `performance.now()` in milliseconds, and frames used `ctx.now` in seconds.
    // Each frame came before the segment start, so the target only moved on the next beat.
    //
    // beatSync.updateTargets(ctx.now)
    //
    // We fixed this with one controller clock for beats and targets.
    // beatSync.updateTargets()
    const { clock, controller } = createBeatingController()
    clock.ms = 10_625

    useMotionUpdatePluginsBeatSync(controller, () => false).pre(createContext({ now: clock.ms / 1000, timeDelta: frameSeconds }))

    // Half of the 250 ms segment toward the left side: easeOutCubic(0.5) of -10 degrees.
    expect(controller.targetY.value).toBeCloseTo(-8.75)
    expect(controller.targetZ.value).toBeCloseTo(8.75)
  })

  it('adds the beat on top of a MAGIC pose that the final phase writes', () => {
    // ROOT CAUSE:
    //
    // The MAGIC pose writes absolute head angles in the final phase.
    // Beat Sync wrote them in the pre phase, so the pose replaced them on every frame.
    //
    // register(useMotionUpdatePluginBeatSync(beatSync), 'pre')
    //
    // We fixed this with a final-phase layer that adds the beat offset after the pose.
    function runFrames(beating: boolean) {
      const { clock, controller } = createBeatingController()
      const context = createContext({ timeDelta: frameSeconds })
      const spring = createLive2DMotionSpring()
      const beatSyncPlugins = useMotionUpdatePluginsBeatSync(controller, () => beating && spring.output.value.active)
      const plugins = [
        beatSyncPlugins.pre,
        useMotionUpdatePluginManualControl(ref({
          active: true,
          ownerId: 'stage:live2d-motion-magic',
          pose: { ...neutralLive2DMotionControlPose, headY: 0.2, headZ: -0.1 },
          dynamics: { follow: 0.6, inertia: 0.35 },
        }), spring),
        beatSyncPlugins.layer,
      ]

      // One second after the beat: the beat reached the left side, and the release after 1.8 s has not started.
      for (let frame = 0; frame < 60; frame += 1) {
        clock.ms += frameSeconds * 1000
        context.now = clock.ms / 1000
        plugins.forEach(plugin => plugin(context))
      }

      return {
        angleY: context.model.getParameterValueById('ParamAngleY'),
        angleZ: context.model.getParameterValueById('ParamAngleZ'),
      }
    }

    const withoutBeat = runFrames(false)
    const withBeat = runFrames(true)

    expect(withBeat.angleY - withoutBeat.angleY).toBeCloseTo(-10, 0)
    expect(withBeat.angleZ - withoutBeat.angleZ).toBeCloseTo(10, 0)
  })

  it('settles instead of swinging wider when frames are long', () => {
    const { clock, controller } = createBeatingController()
    const context = createContext({ timeDelta: 0.1 })
    const plugin = useMotionUpdatePluginsBeatSync(controller, () => false).pre

    // 100 ms frames, as Pixi gives at its lowest frame rate. The release starts 1.8 s after the beat.
    for (let frame = 0; frame < 15; frame += 1) {
      clock.ms += 100
      plugin(context)
    }

    expect(context.model.getParameterValueById('ParamAngleY')).toBeCloseTo(-10, 0)
  })

  it('leaves the head to the pre-phase plugin when no pose is layered', () => {
    const { controller } = createBeatingController()
    const context = createContext({ timeDelta: frameSeconds })
    const plugins = useMotionUpdatePluginsBeatSync(controller, () => false)

    plugins.pre(context)
    plugins.layer(context)

    expect(context.model.setParameterValueById).toHaveBeenCalledWith('ParamAngleY', expect.any(Number))
    expect(context.model.addParameterValueById).not.toHaveBeenCalled()
  })

  it('stops the pre-phase plugin while a pose is layered', () => {
    const { controller } = createBeatingController()
    const context = createContext({ timeDelta: frameSeconds })

    useMotionUpdatePluginsBeatSync(controller, () => true).pre(context)

    expect(context.model.setParameterValueById).not.toHaveBeenCalled()
  })

  it('carries the current beat offset into the layer when a pose starts', () => {
    const { clock, controller } = createBeatingController()
    const context = createContext({ timeDelta: frameSeconds })
    let poseActive = false
    const plugins = useMotionUpdatePluginsBeatSync(controller, () => poseActive)

    // Half a second without a pose: the beat reaches the left side.
    for (let frame = 0; frame < 30; frame += 1) {
      clock.ms += frameSeconds * 1000
      plugins.pre(context)
      plugins.layer(context)
    }

    poseActive = true
    clock.ms += frameSeconds * 1000
    plugins.pre(context)
    plugins.layer(context)

    expect(context.model.addParameterValueById).toHaveBeenCalledWith('ParamAngleY', expect.closeTo(-10, 0))
  })

  it('hands a settled velocity back when a pose ends', () => {
    const { clock, controller } = createBeatingController()
    const context = createContext({ timeDelta: frameSeconds })
    let poseActive = false
    const plugins = useMotionUpdatePluginsBeatSync(controller, () => poseActive)
    const runFrames = (count: number) => {
      for (let frame = 0; frame < count; frame += 1) {
        clock.ms += frameSeconds * 1000
        plugins.pre(context)
        plugins.layer(context)
      }
    }

    // The head swings toward the left side, then a pose holds it while the beat settles there.
    runFrames(6)
    expect(Math.abs(controller.velocityY.value)).toBeGreaterThan(1)
    poseActive = true
    runFrames(60)

    expect(controller.velocityY.value).toBeCloseTo(0, 1)
  })

  it.each([
    { name: 'starts', before: false },
    { name: 'ends', before: true },
  ])('adds the current beat on the frame where a pose $name', ({ before }) => {
    const { clock, controller } = createBeatingController()
    const context = createContext({ timeDelta: frameSeconds })
    let poseActive = before
    const plugins = useMotionUpdatePluginsBeatSync(controller, () => poseActive)

    // Half a second: the beat reaches the left side.
    for (let frame = 0; frame < 30; frame += 1) {
      clock.ms += frameSeconds * 1000
      plugins.pre(context)
      plugins.layer(context)
    }

    vi.mocked(context.model.addParameterValueById).mockClear()
    clock.ms += frameSeconds * 1000
    plugins.pre(context)
    // The manual-control plugin starts or settles its spring between the two Beat Sync plugins.
    poseActive = !before
    plugins.layer(context)

    expect(context.model.addParameterValueById).toHaveBeenCalledWith('ParamAngleY', expect.closeTo(-10, 0))
  })
})

describe('touch reaction plugin', () => {
  it('adds the reaction on top of the other motion and narrows the eyes', () => {
    const context = createContext({ now: 12 })
    context.model.setParameterValueById('ParamAngleY', 4)
    context.model.setParameterValueById('ParamAngleZ', -2)
    context.model.setParameterValueById('ParamEyeROpen', 0.8)
    const sample = vi.fn(() => ({ angleX: 0, angleY: -6, angleZ: 5, bodyAngleX: 0, bodyAngleY: 0, eyeSquint: 0.5 }))

    useMotionUpdatePluginTouchReaction(sample)(context)

    expect(sample).toHaveBeenCalledWith(12)
    expect(context.model.getParameterValueById('ParamAngleY')).toBe(-2)
    expect(context.model.getParameterValueById('ParamAngleZ')).toBe(3)
    expect(context.model.getParameterValueById('ParamEyeLOpen')).toBe(0.5)
    expect(context.model.getParameterValueById('ParamEyeROpen')).toBeCloseTo(0.4)
  })
})

describe('light squint plugin', () => {
  const frameSeconds = 1 / 120

  /** Runs the plugin over `seconds` of frames and returns the final eye value. */
  function run(plugin: ReturnType<typeof useMotionUpdatePluginLightSquint>, seconds: number, context = createContext({ timeDelta: frameSeconds })) {
    for (let frame = 0; frame < Math.round(seconds / frameSeconds); frame += 1)
      plugin(context)
    return context.model.getParameterValueById('ParamEyeLOpen') as number
  }

  it('leaves the eyes open while the screen level holds still', () => {
    // ROOT CAUSE:
    //
    // A squint driven by the screen level would hold the eyes narrowed for as
    // long as a bright application is in front, which is the ordinary desktop.
    // The signal is the gap between a fast and a slow follower, so a steady
    // level keeps the eyes open.
    const plugin = useMotionUpdatePluginLightSquint(() => 0.95, () => 1)

    expect(run(plugin, 20)).toBe(1)
  })

  it('narrows the eyes when the screen brightens and reopens them after', () => {
    let exposure = 0.15
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 0.5)
    const context = createContext({ timeDelta: frameSeconds })

    run(plugin, 1, context)
    exposure = 0.85
    const duringChange = run(plugin, 0.6, context)
    expect(duringChange).toBeLessThan(0.85)

    const afterAdapting = run(plugin, 6, context)
    expect(afterAdapting).toBe(1)
  })

  it('opens back on its own schedule instead of trailing the light measurement', () => {
    // ROOT CAUSE:
    //
    // The squint was read off the follower gap, which decays exponentially,
    // so the eyes sat a few percent short of open for ten seconds. The gap
    // now only proposes a depth while it opens; a steady release then reaches
    // fully open at a definite time.
    let exposure = 0
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 1)
    const context = createContext({ timeDelta: frameSeconds })

    run(plugin, 1, context)
    exposure = 1

    const atPeak = run(plugin, 0.4, context)
    expect(atPeak).toBeLessThan(0.5)
    // Still on the way back one second in, so the recovery is visible.
    expect(run(plugin, 0.6, context)).toBeLessThan(1)
    // And finished a few seconds in, with no tail left behind.
    expect(run(plugin, 4, context)).toBe(1)
  })

  it('never narrows past the floor that keeps the blink plugin running', () => {
    // The blink plugin skips a blink once both eyes sit at or below 0.15, so a
    // squint that reached that far would stop the character blinking.
    let exposure = 0
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 4)
    const context = createContext({ timeDelta: frameSeconds })

    run(plugin, 1, context)
    exposure = 1

    expect(run(plugin, 0.5, context)).toBeGreaterThanOrEqual(0.2)
  })

  it('leaves eyes that an expression already narrowed past the floor alone', () => {
    // ROOT CAUSE:
    //
    // A floor on the multiplier let the value land under the blink threshold
    // once an expression lowered the base, and a floor on the value would
    // widen a deliberately narrowed eye. The floor is now the smaller of
    // itself and the base, so it only narrows.
    let exposure = 0
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 4)
    const context = createContext({ timeDelta: frameSeconds })
    context.model.setParameterValueById('ParamEyeLOpen', 0.08)
    context.model.setParameterValueById('ParamEyeROpen', 0.08)

    run(plugin, 1, context)
    exposure = 1

    expect(run(plugin, 0.5, context)).toBeCloseTo(0.08, 5)
  })

  it('does not compound its own output when no other plugin writes the eyes', () => {
    // ROOT CAUSE:
    //
    // The plugin multiplies the value on the parameter. On a frame where
    // nothing else wrote the eyes, that value is its own previous output, so
    // the squint compounded and shut the eyes within a second. The plugin now
    // resolves a value it wrote back to its base.
    let exposure = 0
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 0.5)
    const context = createContext({ timeDelta: frameSeconds })

    run(plugin, 1, context)
    exposure = 1
    const atPeak = run(plugin, 0.5, context)
    const oneSecondLater = run(plugin, 1, context)

    expect(atPeak).toBeGreaterThan(0.4)
    // Recovery raises the value. Compounding would instead drive it to the floor.
    expect(oneSecondLater).toBeGreaterThan(atPeak)
  })

  it('ignores the light change that moving the window brings', () => {
    // ROOT CAUSE:
    //
    // Dragging the window swaps the desktop behind it, so the character
    // squinted at every move even though no light had changed. A change of
    // placement now pins both followers to the level until the surroundings
    // settle, so only light that changes under a still window counts.
    let exposure = 0
    let placement = '0,0,400,600'
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 1, () => placement)
    const context = createContext({ timeDelta: frameSeconds })

    run(plugin, 1, context)

    // A drag: the window moves while the desktop behind it turns bright.
    for (let step = 0; step < 30; step += 1) {
      placement = `${step * 8},0,400,600`
      exposure = Math.min(1, step / 12)
      run(plugin, 0.05, context)
    }

    expect(context.model.setParameterValueById).not.toHaveBeenCalled()
  })

  it('still reacts to light that changes while the window stands still', () => {
    let exposure = 0
    const placement = '0,0,400,600'
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 1, () => placement)
    const context = createContext({ timeDelta: frameSeconds })

    run(plugin, 1, context)
    exposure = 1

    expect(run(plugin, 0.4, context)).toBeLessThan(0.5)
  })

  it('reacts less to a second brightening that follows a short dark spell', () => {
    // ROOT CAUSE:
    //
    // Both followers moved at one speed, so a few seconds of dark reset the
    // adaptation and the next brightening drew the full reflex. An eye adapts
    // to bright in seconds and to dark over minutes. The adapted follower now
    // falls far slower than it rises.
    let exposure = 0.15
    const placement = '0,0,400,600'
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 1, () => placement)
    const context = createContext({ timeDelta: frameSeconds })

    function brightenAndMeasure() {
      exposure = 0.85
      let narrowest = 1
      for (let frame = 0; frame < Math.round(6 / frameSeconds); frame += 1) {
        plugin(context)
        narrowest = Math.min(narrowest, context.model.getParameterValueById('ParamEyeLOpen') as number)
      }
      return narrowest
    }

    run(plugin, 3, context)
    const first = brightenAndMeasure()

    exposure = 0.15
    run(plugin, 2, context)
    const second = brightenAndMeasure()

    expect(first).toBeLessThan(0.4)
    // The same change again, and the eyes hold much wider than the first time.
    expect(second).toBeGreaterThan(first + 0.3)
  })

  it('recovers its full reaction after a long enough dark spell', () => {
    let exposure = 0.15
    const placement = '0,0,400,600'
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 1, () => placement)
    const context = createContext({ timeDelta: frameSeconds })

    function brightenAndMeasure() {
      exposure = 0.85
      let narrowest = 1
      for (let frame = 0; frame < Math.round(6 / frameSeconds); frame += 1) {
        plugin(context)
        narrowest = Math.min(narrowest, context.model.getParameterValueById('ParamEyeLOpen') as number)
      }
      return narrowest
    }

    run(plugin, 3, context)
    brightenAndMeasure()

    exposure = 0.15
    run(plugin, 5, context)
    const afterShortDark = brightenAndMeasure()

    exposure = 0.15
    run(plugin, 60, context)
    const afterLongDark = brightenAndMeasure()

    expect(afterLongDark).toBeLessThan(afterShortDark - 0.1)
  })

  it('hands the eyes back on the frame the amount drops to zero', () => {
    // ROOT CAUSE:
    //
    // The off branch reset the followers and returned, leaving the narrowed
    // values on the model. A motion with no eye curves then kept the squint
    // after the feature was switched off. The off branch now runs the same
    // hand-back as the frame a squint ends on.
    let exposure = 0
    let amount = 1
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => amount)
    const context = createContext({ timeDelta: frameSeconds })

    run(plugin, 1, context)
    exposure = 1
    const narrowed = run(plugin, 0.3, context)
    expect(narrowed).toBeLessThan(0.9)

    amount = 0
    plugin(context)

    expect(context.model.getParameterValueById('ParamEyeLOpen')).toBe(1)
  })

  it('stays out of the way at zero amount', () => {
    let exposure = 0
    const plugin = useMotionUpdatePluginLightSquint(() => exposure, () => 0)
    const context = createContext({ timeDelta: frameSeconds })

    run(plugin, 1, context)
    exposure = 1
    run(plugin, 2, context)

    expect(context.model.setParameterValueById).not.toHaveBeenCalled()
  })
})
