<script setup lang="ts">
import type { Drawing } from './drawing-progress'

import ExportRecoveryPreview from './export-recovery-preview.vue'

const matched: Drawing = { stepId: 'a', authorization: 'granted', dispatch: 'delivered', result: 'verified', freshness: 'unchanged' }
const firstTwo: Drawing[] = [matched, { ...matched, stepId: 'b' }]
const third: Drawing = { ...matched, stepId: 'c' }
const checked = [...firstTwo, third]
const waiting: Drawing[] = [...firstTwo, { ...third, result: 'unknown' }]
const edited: Drawing[] = [...firstTwo, { ...third, result: 'unknown', freshness: 'dependency_changed' }]
const unresolved: Drawing[] = [
  { ...matched, dispatch: 'not_dispatched', result: 'not_run' },
  { ...matched, stepId: 'b', dispatch: 'unknown', result: 'unknown' },
  { ...third, result: 'not_verified' },
]
</script>

<template>
  <Story title="Drawing export preview" group="chat">
    <Variant id="waiting" title="Two checked, one waiting">
      <ExportRecoveryPreview :steps="waiting" />
    </Variant>
    <Variant id="checked" title="Three checked">
      <ExportRecoveryPreview :steps="checked" />
    </Variant>
    <Variant id="edited" title="Source of the third drawing changed">
      <ExportRecoveryPreview :steps="edited" />
    </Variant>
    <Variant id="unresolved" title="Not sent, unknown and mismatched">
      <ExportRecoveryPreview :steps="unresolved" />
    </Variant>
    <Variant id="closed" title="Check closed">
      <ExportRecoveryPreview :steps="checked" closed />
    </Variant>
  </Story>
</template>
