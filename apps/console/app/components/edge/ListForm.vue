<script setup lang="ts">
/** Create or edit one IP list: a name and its addresses or CIDR ranges. */
import { computed } from 'vue'
import { injectEdgeSecurity } from '~/composables/useEdgeSecurity'

const s = injectEdgeSecurity()
const { tr, action, data, addresses } = s
const list = computed(() => s.list.value!)
const pending = computed(() => action.pending.value)
const isNew = computed(() => !data.value?.lists.some((l) => l.id === list.value.id))
</script>

<template>
  <form class="list-form" @submit.prevent="s.saveList()">
    <header class="form-h">
      <h2 class="pnl-t">{{ tr(isNew ? 'newList' : 'editList') }}</h2>
      <span v-if="!isNew" class="pnl-sub">{{ list.name }}</span>
    </header>
    <section class="fsec">
      <h3 class="fsec-h">{{ tr('listSection') }}</h3>
      <div class="fsec-b pnl-grid">
        <label class="control-field"
          >{{ tr('name')
          }}<input v-model.trim="list.name" maxlength="80" required :disabled="pending"
        /></label>
        <div class="control-field span-all">
          <label class="control-field"
            >{{ tr('ip')
            }}<textarea
              v-model="addresses"
              required
              rows="8"
              placeholder="192.0.2.0/24"
              :disabled="pending"
            />
          </label>
          <p class="dlg-hint">{{ tr('addressesHint') }}</p>
        </div>
      </div>
    </section>
    <div class="pnl-form-acts">
      <UiButton type="button" :disabled="pending" @click="s.close()">{{ tr('cancel') }}</UiButton>
      <UiButton type="submit" variant="primary" :disabled="pending">{{ tr('save') }}</UiButton>
    </div>
  </form>
</template>

<style scoped>
.list-form {
  display: grid;
  gap: 14px;
  min-width: 0;
}
.form-h {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 10px;
  overflow-wrap: anywhere;
}
h3.fsec-h {
  margin: 0;
}
textarea {
  width: 100%;
  font-family: 'Geist Mono', monospace;
  font-size: 12.5px;
  resize: vertical;
}
</style>
