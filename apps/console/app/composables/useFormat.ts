import { computed } from 'vue'
import {
  exactBytes as baseExactBytes,
  exactDuration as baseExactDuration,
  formatBytes as baseFormatBytes,
  formatDuration as baseFormatDuration,
  formatSampleInterval as baseFormatSampleInterval,
  type ByteUnits,
  type DurationUnits,
  type NumericInput,
  type SampleUnits,
} from '~/utils/format'
import { useI18n } from './useI18n'

/** Shared compact formatters with unit labels resolved from the active locale. */
export function useFormat() {
  const { t } = useI18n()
  const durationUnits = computed<DurationUnits>(() => ({
    ms: t('unit.duration.ms'),
    s: t('unit.duration.s'),
    min: t('unit.duration.min'),
    h: t('unit.duration.h'),
    d: t('unit.duration.d'),
  }))
  const byteUnits = computed<ByteUnits>(() => ({
    B: t('unit.bytes.B'),
    KiB: t('unit.bytes.KiB'),
    MiB: t('unit.bytes.MiB'),
    GiB: t('unit.bytes.GiB'),
    TiB: t('unit.bytes.TiB'),
    PiB: t('unit.bytes.PiB'),
    byteOne: t('unit.bytes.one'),
    byteMany: t('unit.bytes.many'),
  }))
  const sampleUnits = computed<SampleUnits>(() => ({
    second: t('unit.interval.s'),
    minute: t('unit.interval.m'),
  }))
  return {
    formatDuration: (value: NumericInput) => baseFormatDuration(value, durationUnits.value),
    exactDuration: (value: NumericInput) => baseExactDuration(value, durationUnits.value),
    formatBytes: (value: NumericInput) => baseFormatBytes(value, byteUnits.value),
    exactBytes: (value: NumericInput) => baseExactBytes(value, byteUnits.value),
    formatSampleInterval: (value: number) => baseFormatSampleInterval(value, sampleUnits.value),
  }
}
