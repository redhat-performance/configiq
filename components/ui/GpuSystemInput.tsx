'use client'

import * as React from 'react'
import {
  Label,
  Select,
  SelectList,
  SelectGroup,
  SelectOption,
  MenuToggle,
} from '@patternfly/react-core'
import { getAppConfig } from '@/lib/app-config'
import type { GpuOption } from '@/lib/hooks/useCatalog'
import styles from './GpuSystemInput.module.css'

interface GpuSystemInputProps {
  id: string
  value: string
  onChange: (value: string) => void
  gpuOptions: GpuOption[]
  /** Systems with measurements for the selected model; annotated and sorted first. */
  testedSystemIds?: string[]
  /** Systems with measurements may sort first even without a validated badge. */
  preferredSystemIds?: readonly string[]
  /** When set, prepend an option with an empty value that clears the filter. */
  allLabel?: string
  /** Shown in place of the options when the list is empty. */
  emptyLabel?: string
  /** Disable the toggle and its menu, for example while a request is running. */
  isDisabled?: boolean
  /** Optional help trigger rendered beside the label. */
  labelHelp?: React.ReactNode
}

export function GpuSystemInput({
  id,
  value,
  onChange,
  gpuOptions,
  testedSystemIds = [],
  preferredSystemIds = testedSystemIds,
  allLabel,
  emptyLabel = 'Loading GPU catalog…',
  isDisabled = false,
  labelHelp,
}: GpuSystemInputProps) {
  const [open, setOpen] = React.useState(false)
  /**
   * The option a value names: exactly first, then ignoring case, so a value a
   * link spelled differently still shows the filter it selects. The value
   * itself is never rewritten: the request keeps what the reader's link said.
   */
  const selectedOption = value
    ? gpuOptions.find(g => g.systemId === value)
      ?? gpuOptions.find(g => g.systemId.toLowerCase() === value.toLowerCase())
    : undefined
  const current = selectedOption
  const testedSystems = React.useMemo(() => new Set(testedSystemIds), [testedSystemIds])
  const preferredSystems = React.useMemo(() => new Set(preferredSystemIds), [preferredSystemIds])

  const architectureGroups = React.useMemo(() => {
    const groups = new Map<string, GpuOption[]>()
    for (const g of gpuOptions) {
      const vendor = g.vendor ?? ''
      const arch = g.architecture ?? 'other'
      const archLabel = arch.charAt(0).toUpperCase() + arch.slice(1)
      const vendorLabel = vendor.charAt(0).toUpperCase() + vendor.slice(1)
      const key = vendorLabel ? `${vendorLabel} ${archLabel}` : archLabel
      const list = groups.get(key)
      if (list) list.push(g)
      else groups.set(key, [g])
    }
    return new Map(
      [...groups.entries()]
        .sort(([a], [b]) => {
          const aOther = a.toLowerCase() === 'other' || a.toLowerCase().endsWith(' other')
          const bOther = b.toLowerCase() === 'other' || b.toLowerCase().endsWith(' other')
          if (aOther && !bOther) return 1
          if (!aOther && bOther) return -1
          return a.localeCompare(b)
        })
        .map(([groupLabel, gpus]) =>
          [
            groupLabel,
            [...gpus].sort((a, b) => {
              const priority = Number(preferredSystems.has(b.systemId)) - Number(preferredSystems.has(a.systemId))
              return priority !== 0 ? priority : a.label.localeCompare(b.label)
            }),
          ] as const,
        ),
    )
  }, [gpuOptions, preferredSystems])

  const selectedLabel = value === '' && allLabel
    ? allLabel
    : selectedOption
      ? `${selectedOption.label}${selectedOption.vramGb ? ` — ${selectedOption.vramGb} GB` : ''}`
      : 'Select GPU system…'

  const toggle = (tRef: React.RefObject<HTMLButtonElement>) => (
    <MenuToggle
      ref={tRef}
      onClick={() => { if (!isDisabled) setOpen(!open) }}
      isExpanded={open && !isDisabled}
      isDisabled={isDisabled}
      isFullWidth
      className={styles.menuToggle}
    >
      {selectedLabel}
    </MenuToggle>
  )

  const handleSelect = (_event: React.MouseEvent | undefined, val: string | number | undefined) => {
    if (isDisabled) return
    if (typeof val === 'string') {
      onChange(val)
      setOpen(false)
    }
  }

  return (
    <div className={styles.wrapper}>
      <span className={styles.labelGroup}>
        <label htmlFor={id} className={styles.label}>GPU system</label>
        {labelHelp}
      </span>
      <Select
        id={id}
        isOpen={open && !isDisabled}
        selected={value}
        onSelect={handleSelect}
        onOpenChange={next => { if (!isDisabled) setOpen(next) }}
        toggle={toggle}
        popperProps={{ width: 'trigger', maxWidth: 'trigger' }}
      >
        <SelectList className={styles.selectList}>
          {allLabel && (
            <SelectOption value="" isSelected={value === ''}>
              {allLabel}
            </SelectOption>
          )}
          {gpuOptions.length === 0 ? (
            <SelectOption isDisabled value="__empty__">
              {emptyLabel}
            </SelectOption>
          ) : (
            [...architectureGroups.entries()].map(([groupLabel, gpus]) => (
              <SelectGroup key={groupLabel} label={groupLabel}>
                {gpus.map(g => (
                  <SelectOption
                    key={g.systemId}
                    value={g.systemId}
                    isSelected={g === selectedOption}
                  >
                    <div className={styles.optionContent}>
                      <span>
                        {g.label}
                        {testedSystems.has(g.systemId) && (
                          <Label color="blue" isCompact style={{ marginLeft: 8 }}>Tested</Label>
                        )}
                      </span>
                      <span className={styles.specs}>
                        {g.vramGb ? `${g.vramGb} GB` : ''}
                      </span>
                    </div>
                  </SelectOption>
                ))}
              </SelectGroup>
            ))
          )}
        </SelectList>
      </Select>
      {current && (
        <div className={styles.helperText}>
          {[
            current.bandwidthTbps != null ? `${current.bandwidthTbps} TB/s` : null,
            current.tflopsBf16 != null ? `${current.tflopsBf16.toFixed(0)} TFLOPS` : null,
          ].filter(Boolean).join(' · ')}
        </div>
      )}
    </div>
  )
}
