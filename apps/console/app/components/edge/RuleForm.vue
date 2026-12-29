<script setup lang="ts">
/**
 * Create or edit one firewall or rate-limit rule. Three sections: the rule's
 * name and scope, the request conditions it matches, and what happens then.
 * Ordering, simulation and the on/off switch sit under Options.
 */
import { computed } from 'vue'
import { EDGE_COUNT_BY, injectEdgeSecurity } from '~/composables/useEdgeSecurity'
import EdgeConditionGroups from './ConditionGroups.vue'

const s = injectEdgeSecurity()
const { tr, edgeMessage, action, data, target, conflict, candidates, invalidSkip } = s
const edit = computed(() => s.edit.value!)
const pending = computed(() => action.pending.value)
const isNew = computed(() => !data.value?.rules.some((r) => r.id === edit.value.id))
const isLimit = computed(() => edit.value.action === 'limit')
</script>

<template>
  <form class="rule-form" @submit.prevent="s.publish(edit)">
    <header class="form-h">
      <h2 class="pnl-t">{{ tr(isNew ? 'new' : 'editRule') }}</h2>
      <span v-if="!isNew" class="pnl-sub">{{ edit.name }}</span>
    </header>

    <section class="fsec">
      <h3 class="fsec-h">{{ tr('ruleSection') }}</h3>
      <div class="fsec-b pnl-grid">
        <label class="control-field"
          >{{ tr('name')
          }}<input v-model.trim="edit.name" required maxlength="80" :disabled="pending"
        /></label>
        <label v-if="!s.props.resource" class="control-field"
          >{{ tr('scope')
          }}<UiSelect v-model="edit.resource" :disabled="pending" @change="s.resetScope(edit)">
            <option value="">{{ tr('all') }}</option>
            <option v-for="x in data?.resources" :key="x.id" :value="x.id">
              <!-- ux-lint-ignore: raw-enum-text kind is the product noun (Worker, App), as before the split -->
              {{ x.kind }} / {{ x.name }} / {{ x.cell }}
            </option>
          </UiSelect></label
        >
        <label v-if="target?.hosts.length && !edit.port" class="control-field"
          >{{ tr('host')
          }}<UiSelect v-model="edit.host" :disabled="pending"
            ><option value="">{{ tr('any') }}</option
            ><option v-for="h in target.hosts" :key="h">{{ h }}</option></UiSelect
          ></label
        >
        <label v-if="target?.ports.length && !edit.host" class="control-field"
          >{{ tr('port')
          }}<UiSelect v-model="edit.port" :disabled="pending"
            ><option value="">{{ tr('any') }}</option
            ><option v-for="p in target.ports" :key="p">{{ p }}</option></UiSelect
          ></label
        >
      </div>
    </section>

    <section class="fsec">
      <h3 class="fsec-h">{{ tr('matchSection') }}</h3>
      <div class="fsec-b">
        <EdgeConditionGroups :rule="edit" />
      </div>
    </section>

    <section class="fsec">
      <h3 class="fsec-h">{{ tr('thenSection') }}</h3>
      <div class="fsec-b">
        <div v-if="isLimit" class="pnl-grid">
          <label class="control-field"
            >{{ tr('rate')
            }}<input
              v-model.number="edit.rate"
              required
              type="number"
              min="1"
              max="1000000"
              :disabled="pending"
          /></label>
          <label class="control-field"
            >{{ tr('period')
            }}<input
              v-model.number="edit.period"
              required
              type="number"
              min="1"
              max="86400"
              :disabled="pending"
          /></label>
          <label class="control-field"
            >{{ tr('burst')
            }}<input
              v-model.number="edit.burst"
              required
              type="number"
              min="1"
              max="1000000"
              :disabled="pending"
          /></label>
          <div class="control-field">
            <label class="control-field"
              >{{ tr('countBy')
              }}<UiSelect v-model="edit.countBy" :aria-label="tr('countBy')" :disabled="pending"
                ><option v-for="key in EDGE_COUNT_BY" :key="key" :value="key">{{
                  key === 'ip' ? 'IP' : tr(key)
                }}</option></UiSelect
              ></label
            >
            <p v-if="edit.countBy === 'identity'" class="dlg-hint">{{ tr('identityHint') }}</p>
          </div>
          <label class="control-field"
            >{{ tr('mitigation')
            }}<input
              v-model.number="edit.mitigationSeconds"
              type="number"
              required
              min="0"
              max="86400"
              :disabled="pending"
          /></label>
        </div>
        <div v-else class="pnl-grid">
          <label class="control-field"
            >{{ tr('action')
            }}<UiSelect
              v-model="edit.action"
              :aria-label="tr('action')"
              :disabled="pending"
              @change="s.changeAction(edit)"
              ><option value="block">{{ tr('block') }}</option
              ><option value="log">{{ tr('log') }}</option
              ><option value="skip">{{ tr('skip') }}</option></UiSelect
            ></label
          >
          <p class="dlg-hint action-hint">{{ tr(edit.action + 'Help') }}</p>
        </div>
        <fieldset v-if="edit.action === 'skip'" class="targets" :disabled="pending">
          <legend>{{ tr('targets') }}</legend>
          <p v-if="!candidates.length" class="dlg-hint">{{ tr('skipHint') }}</p>
          <label v-for="r in candidates" :key="r.id" class="chk-inline"
            ><input v-model="edit.skipRules" type="checkbox" :value="r.id" /><span
              >{{ r.name }} <span class="muted">· {{ tr(r.action) }} · {{ s.scope(r) }}</span
              ><span v-if="!r.enabled" class="muted"> · {{ tr('disabled') }}</span></span
            ></label
          >
          <p v-if="invalidSkip && candidates.length" class="dlg-hint">{{ tr('skipHint') }}</p>
        </fieldset>
      </div>
    </section>

    <section class="fsec">
      <h3 class="fsec-h">{{ tr('optionsSection') }}</h3>
      <div class="fsec-b pnl-grid">
        <div class="control-field">
          <label class="control-field"
            >{{ tr('priority')
            }}<input
              v-model.number="edit.priority"
              type="number"
              required
              min="0"
              max="10000"
              :disabled="pending"
              @change="s.pruneTargets"
          /></label>
          <p class="dlg-hint">{{ tr('priorityHint') }}</p>
        </div>
        <div class="checks span-all">
          <div v-if="edit.action !== 'log'" class="check">
            <label class="chk-inline"
              ><input v-model="edit.simulate" type="checkbox" :disabled="pending" />{{
                tr('simulate')
              }}</label
            >
            <p class="dlg-hint">{{ tr('simulateHint') }}</p>
          </div>
          <div class="check">
            <label class="chk-inline"
              ><input v-model="edit.enabled" type="checkbox" :disabled="pending" />{{
                tr('enabled')
              }}</label
            >
            <p class="dlg-hint">{{ tr('enabledHint') }}</p>
          </div>
        </div>
      </div>
    </section>

    <div class="pnl-form-acts">
      <p v-if="conflict" role="alert">{{ edgeMessage('skipConflict', { name: conflict.name }) }}</p>
      <UiButton type="button" :disabled="pending" @click="s.close()">{{ tr('cancel') }}</UiButton>
      <UiButton type="submit" variant="primary" :disabled="pending || invalidSkip || !!conflict">{{
        tr('save')
      }}</UiButton>
    </div>
  </form>
</template>

<style scoped>
.rule-form {
  display: grid;
  gap: 14px;
  min-width: 0;
}
.form-h {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 10px;
  min-width: 0;
  overflow-wrap: anywhere;
}
h3.fsec-h {
  margin: 0;
}
.action-hint {
  align-self: end;
  padding-bottom: 8px;
}
.targets {
  display: grid;
  gap: 8px;
  min-width: 0;
  margin: 0;
  padding: 12px 14px;
  border: 1px solid var(--b1);
  border-radius: 8px;
  background: var(--s2);
}
.targets legend {
  padding: 0 4px;
  color: var(--t2);
  font-size: 12.5px;
  font-weight: 500;
}
.targets .chk-inline {
  align-items: flex-start;
  overflow-wrap: anywhere;
}
.targets .chk-inline > input {
  margin-top: 2px;
  flex: none;
}
.checks {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px 14px;
  align-items: start;
}
.check {
  display: grid;
  gap: 3px;
}
.check .dlg-hint {
  padding-left: 20px;
}
</style>
