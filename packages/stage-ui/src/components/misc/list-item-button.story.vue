<script setup lang="ts">
import { Badge, ListItemButton } from '@proj-airi/ui'
import { shallowRef } from 'vue'

const rows = [
  { id: 'release', title: 'AIRI 0.16 is here', date: '12/05', unread: false },
  { id: 'checkin', title: 'Daily check-in is live, and it gives you Flux every day', date: '12/01', unread: true },
  { id: 'survey', title: 'Tell us what to build next', date: '11/28', unread: true },
]
const selected = shallowRef('release')
</script>

<template>
  <Story title="List Item Button" group="misc" :layout="{ type: 'grid', width: 360 }">
    <Variant id="side-list" title="Side list">
      <div :class="['w-66 flex flex-col gap-1.5 p-3', 'bg-neutral-950/[0.03] dark:bg-black/22']">
        <ListItemButton
          v-for="row in rows"
          :key="row.id"
          :title="row.title"
          :description="row.date"
          :selected="row.id === selected"
          @click="selected = row.id"
        >
          <template v-if="row.unread" #trailing>
            <Badge dot />
          </template>
        </ListItemButton>
      </div>
    </Variant>

    <Variant id="background" title="Background decoration">
      <div :class="['w-66 p-3', 'bg-neutral-950/[0.03] dark:bg-black/22']">
        <ListItemButton title="AIRI 0.16 is here" description="12/05" selected>
          <template #background>
            <div :class="['h-full w-full bg-gradient-to-r from-transparent to-primary-300/40']" />
          </template>
        </ListItemButton>
      </div>
    </Variant>
  </Story>
</template>
