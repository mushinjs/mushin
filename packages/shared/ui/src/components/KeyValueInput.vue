<script setup lang="ts">
/** Editable key and value rows, such as environment variables or HTTP headers. */
import { ref, watch } from 'vue'
import { useText } from '../config'
import Button from './Button.vue'
import Input from './Input.vue'

export interface KeyValue {
  key: string
  value: string
}

const props = withDefaults(defineProps<{
  value?: KeyValue[]
  keyPlaceholder?: string
  valuePlaceholder?: string
  /** Treat values as secrets: password inputs, and hide stored `${NAME}` references behind a placeholder until replaced. */
  secret?: boolean
  /** Placeholder shown for a row whose value is already stored as a `${NAME}` reference. */
  savedPlaceholder?: string
  size?: 'small' | 'medium'
  disabled?: boolean
}>(), { value: () => [], size: 'medium' })

const emit = defineEmits<{ 'update:value': [value: KeyValue[]] }>()
const text = useText()

const ENV_REF = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/
const isStoredSecret = (value: unknown): value is string => typeof value === 'string' && (ENV_REF.test(value) || value.includes('…'))

let lastEmitted: KeyValue[] | undefined
const stored = ref<Record<number, string>>({})

watch(() => props.value, (rows) => {
  if (rows === lastEmitted) return
  const next: Record<number, string> = {}
  if (props.secret) {
    rows.forEach((row, index) => {
      if (isStoredSecret(row.value)) next[index] = row.value
    })
  }
  stored.value = next
}, { immediate: true })

function showingStored(index: number) {
  return !!props.secret && !!stored.value[index] && props.value[index]?.value === stored.value[index]
}

function update(rows: KeyValue[]) {
  lastEmitted = rows
  emit('update:value', rows)
}

function set(index: number, field: keyof KeyValue, next: string) {
  const value = field === 'value' && props.secret && !next && stored.value[index] ? stored.value[index] : next
  update(props.value.map((row, i) => (i === index ? { ...row, [field]: value } : row)))
}

function add(at = props.value.length) {
  const shifted: Record<number, string> = {}
  for (const [key, refValue] of Object.entries(stored.value)) {
    const idx = Number(key)
    shifted[idx >= at ? idx + 1 : idx] = refValue
  }
  stored.value = shifted
  update([...props.value.slice(0, at), { key: '', value: '' }, ...props.value.slice(at)])
}

function remove(index: number) {
  const shifted: Record<number, string> = {}
  for (const [key, refValue] of Object.entries(stored.value)) {
    const idx = Number(key)
    if (idx < index) shifted[idx] = refValue
    else if (idx > index) shifted[idx - 1] = refValue
  }
  stored.value = shifted
  update(props.value.filter((_, i) => i !== index))
}
</script>

<template>
  <div class="mu-kv">
    <div v-for="(row, index) in value" :key="index" class="mu-kv__row">
      <Input :value="row.key" :size="size" :placeholder="keyPlaceholder" :disabled="disabled" class="mu-kv__key" @update:value="(next: string) => set(index, 'key', next)" />
      <Input
        :value="showingStored(index) ? '' : row.value"
        :size="size"
        :type="secret ? 'password' : 'text'"
        :show-password-on="secret ? 'click' : undefined"
        :placeholder="showingStored(index) ? (savedPlaceholder || valuePlaceholder) : valuePlaceholder"
        :input-props="{ autocomplete: secret ? 'new-password' : 'off' }"
        :disabled="disabled"
        class="mu-kv__value"
        @update:value="(next: string) => set(index, 'value', next)"
      />
      <Button :size="size" quaternary circle icon="i-lucide-minus" :aria-label="text.remove" :disabled="disabled" @click="remove(index)" />
      <Button :size="size" quaternary circle icon="i-lucide-plus" :aria-label="text.add" :disabled="disabled" @click="add(index + 1)" />
    </div>
    <Button v-if="!value.length" :size="size" dashed icon="i-lucide-plus" class="mu-kv__new" :disabled="disabled" @click="add()">{{ text.add }}</Button>
  </div>
</template>

<style>
.mu-kv {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.mu-kv__row {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.mu-kv__key { flex: 2 1 0; min-width: 0; }
.mu-kv__value { flex: 3 1 0; min-width: 0; }
.mu-kv__new { align-self: stretch; }
</style>
