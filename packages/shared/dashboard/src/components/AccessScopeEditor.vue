<script setup lang="ts">
import { Alert, Form, FormItem, Select, TagsInput, Toggle } from '@mushinjs/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useDataStore } from '../stores/data'
import type { ProviderAccessScope } from '../types'

const scope = defineModel<ProviderAccessScope>({ required: true })
const { t } = useI18n()
const data = useDataStore()
const bots = computed(() => data.bots.map(({ id, name }) => ({ value: id, label: name })))
</script>

<template>
  <Form class="scope">
    <Alert type="info">{{ t('billing.noDefault') }}</Alert>
    <FormItem :label="t('billing.fairy')">
      <Toggle v-model:value="scope.allowFairy" :aria-label="t('billing.fairy')" />
    </FormItem>
    <FormItem :label="t('billing.bots')">
      <Select v-model:value="scope.allowedBotIds" multiple filterable :options="bots" :placeholder="t('billing.allBots')" />
    </FormItem>
    <FormItem :label="t('billing.users')">
      <TagsInput v-model:value="scope.allowedUserIds" :placeholder="t('billing.allUsers')" />
    </FormItem>
    <FormItem :label="t('billing.fallback')">
      <Toggle v-model:value="scope.allowCrossBillingFallback" :aria-label="t('billing.fallback')" />
    </FormItem>
    <Alert v-if="scope.allowCrossBillingFallback" type="warning">{{ t('billing.risk') }}</Alert>
    <Alert v-else type="info">{{ t('billing.isolated') }}</Alert>
  </Form>
</template>

<style scoped>
.scope {
  padding: 14px;
  border: 1px solid var(--line);
  border-radius: var(--radius);
}
</style>
