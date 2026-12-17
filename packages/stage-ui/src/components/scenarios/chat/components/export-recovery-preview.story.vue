<script setup lang="ts">
import ExportRecoveryPreview from './export-recovery-preview.vue'

type Drawing = InstanceType<typeof ExportRecoveryPreview>['$props']['steps'][number]

const matched: Drawing = { stepId: 'a', authorization: 'granted', dispatch: 'delivered', result: 'verified', freshness: 'unchanged' }
const firstTwo: Drawing[] = [matched, { ...matched, stepId: 'b' }]
const third: Drawing = { ...matched, stepId: 'c' }
const checked = [...firstTwo, third]
const waiting: Drawing[] = [...firstTwo, { ...third, result: 'unknown' }]
const edited: Drawing[] = [...firstTwo, { ...third, result: 'unknown', freshness: 'dependency_changed' }]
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
    <Variant id="closed" title="Check closed">
      <ExportRecoveryPreview :steps="[]" closed />
    </Variant>
  </Story>
</template>
