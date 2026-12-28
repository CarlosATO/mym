'use client'

import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { Building2, Check, ChevronDown, X } from 'lucide-react'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import type { BsaleSupplierFilterOption } from './bsale-reconciliation-view-model'
import {
  filterAndRankSupplierOptions,
  splitHighlightSegments,
} from './inbox-table-layout'

interface SupplierSmartComboboxProps {
  options: BsaleSupplierFilterOption[]
  value: string
  onChange: (rutNormalized: string) => void
  className?: string
}

type ComboItem =
  | { kind: 'ALL'; key: 'ALL' }
  | { kind: 'SUPPLIER'; key: string; option: BsaleSupplierFilterOption }

function HighlightedText({ text, query }: { text: string; query: string }) {
  const segments = splitHighlightSegments(text, query)
  return (
    <>
      {segments.map((seg, idx) =>
        seg.match ? (
          <strong key={idx} className="font-bold text-theme-text">
            {seg.text}
          </strong>
        ) : (
          <span key={idx}>{seg.text}</span>
        ),
      )}
    </>
  )
}

export function SupplierSmartCombobox({
  options,
  value,
  onChange,
  className,
}: SupplierSmartComboboxProps) {
  const listboxId = useId()
  const containerRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)

  const selectedOption = useMemo(
    () => (value === 'ALL' ? null : options.find(opt => opt.rutNormalized === value) ?? null),
    [options, value],
  )

  const rankedOptions = useMemo(
    () => filterAndRankSupplierOptions(options, query),
    [options, query],
  )

  const items = useMemo<ComboItem[]>(() => {
    const list: ComboItem[] = []
    if (query.trim() === '') {
      list.push({ kind: 'ALL', key: 'ALL' })
    }
    for (const option of rankedOptions) {
      list.push({ kind: 'SUPPLIER', key: option.rutNormalized, option })
    }
    return list
  }, [query, rankedOptions])

  const clampedActiveIndex =
    items.length === 0 ? -1 : Math.min(activeIndex, items.length - 1)

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false)
        setQuery('')
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [open])

  useEffect(() => {
    if (!open && document.activeElement === inputRef.current) {
      inputRef.current?.blur()
    }
  }, [open])

  useEffect(() => {
    if (!open || clampedActiveIndex < 0) return
    document
      .getElementById(`${listboxId}-opt-${clampedActiveIndex}`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [open, clampedActiveIndex, listboxId])

  const commitSelection = useCallback(
    (rut: string) => {
      onChange(rut)
      setOpen(false)
      setQuery('')
      setActiveIndex(0)
    },
    [onChange],
  )

  const openDropdown = () => {
    if (!open) {
      setQuery('')
      setActiveIndex(0)
      setOpen(true)
    }
  }

  const inputValue = open ? query : selectedOption?.supplierName ?? ''
  const placeholder = open
    ? selectedOption
      ? selectedOption.supplierName
      : 'Buscar proveedor o RUT…'
    : `Proveedores (${options.length})`

  return (
    <div ref={containerRef} className={cn('relative', className)}>
      <Building2 className="pointer-events-none absolute left-1.5 top-1.5 h-3 w-3 text-theme-text-muted" />
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-label="Filtrar por proveedor"
        aria-expanded={open}
        aria-autocomplete="list"
        aria-controls={listboxId}
        aria-activedescendant={
          open && clampedActiveIndex >= 0
            ? `${listboxId}-opt-${clampedActiveIndex}`
            : undefined
        }
        value={inputValue}
        placeholder={placeholder}
        onFocus={openDropdown}
        onClick={openDropdown}
        onChange={e => {
          setQuery(e.target.value)
          setActiveIndex(0)
          if (!open) setOpen(true)
        }}
        onKeyDown={e => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            if (!open) {
              openDropdown()
              return
            }
            setActiveIndex(prev => (items.length === 0 ? 0 : Math.min(prev + 1, items.length - 1)))
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            if (!open) {
              openDropdown()
              return
            }
            setActiveIndex(prev => Math.max(prev - 1, 0))
          } else if (e.key === 'Enter') {
            if (!open) return
            e.preventDefault()
            const target = items[clampedActiveIndex >= 0 ? clampedActiveIndex : 0]
            if (target) {
              commitSelection(target.kind === 'ALL' ? 'ALL' : target.option.rutNormalized)
            }
          } else if (e.key === 'Escape') {
            if (!open) return
            e.preventDefault()
            setOpen(false)
            setQuery('')
          }
        }}
        className={cn(
          erpInputClass,
          'h-6 w-full truncate rounded pl-6 pr-6 text-[11px]',
          !open && selectedOption && 'font-medium text-theme-text',
        )}
      />

      {value !== 'ALL' || (open && query !== '') ? (
        <button
          type="button"
          onMouseDown={e => e.preventDefault()}
          onClick={() => {
            if (open && query !== '') {
              setQuery('')
              setActiveIndex(0)
              inputRef.current?.focus()
            } else {
              commitSelection('ALL')
            }
          }}
          aria-label="Limpiar proveedor"
          title={open && query !== '' ? 'Limpiar búsqueda' : 'Mostrar todos los proveedores'}
          className="absolute right-1 top-1 inline-flex h-4 w-4 items-center justify-center rounded text-theme-text-muted hover:bg-theme-bg hover:text-theme-text"
        >
          <X className="h-3 w-3" />
        </button>
      ) : (
        <ChevronDown
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute right-1.5 top-1.5 h-3 w-3 text-theme-text-muted transition-transform',
            open && 'rotate-180',
          )}
        />
      )}

      {open && (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Sugerencias de proveedores"
          className="absolute right-0 top-full z-50 mt-1 w-80 sm:w-96 rounded-md border border-theme-border bg-theme-surface p-1 text-[11px] shadow-lg"
        >
          <div className="max-h-72 overflow-y-auto pr-0.5">
            {items.length === 0 ? (
              <div className="px-2.5 py-4 text-center text-[11px] text-theme-text-muted">
                Sin proveedores para «{query.trim()}»
              </div>
            ) : (
              items.map((item, idx) => {
                const isActive = idx === clampedActiveIndex
                if (item.kind === 'ALL') {
                  const isSelected = value === 'ALL'
                  return (
                    <button
                      key="ALL"
                      id={`${listboxId}-opt-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onMouseDown={e => e.preventDefault()}
                      onClick={() => commitSelection('ALL')}
                      className={cn(
                        'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left transition-colors',
                        isActive
                          ? 'bg-sky-50 text-sky-900 dark:bg-sky-950/50 dark:text-sky-200'
                          : 'text-theme-text hover:bg-theme-surface-hover',
                      )}
                    >
                      <span className="flex min-w-0 items-center gap-1.5 font-medium">
                        <Check
                          className={cn(
                            'h-3 w-3 shrink-0',
                            isSelected ? 'opacity-100 text-sky-600 dark:text-sky-400' : 'opacity-0',
                          )}
                        />
                        <span className="truncate">
                          Todos los proveedores
                        </span>
                      </span>
                      <span className="shrink-0 tabular-nums text-[10px] text-theme-text-muted">
                        ({options.length})
                      </span>
                    </button>
                  )
                }

                const { option } = item
                const isSelected = value === option.rutNormalized
                return (
                  <button
                    key={option.rutNormalized}
                    id={`${listboxId}-opt-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => commitSelection(option.rutNormalized)}
                    className={cn(
                      'flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left transition-colors',
                      isActive
                        ? 'bg-sky-50 text-sky-900 dark:bg-sky-950/50 dark:text-sky-200'
                        : 'text-theme-text hover:bg-theme-surface-hover',
                    )}
                  >
                    <span className="flex min-w-0 items-start gap-1.5">
                      <Check
                        className={cn(
                          'mt-0.5 h-3 w-3 shrink-0',
                          isSelected ? 'opacity-100 text-sky-600 dark:text-sky-400' : 'opacity-0',
                        )}
                      />
                      <span className="min-w-0">
                        <span className="block truncate text-theme-text">
                          <HighlightedText text={option.supplierName} query={query} />
                        </span>
                        <span className="block font-mono text-[10px] text-theme-text-muted tabular-nums">
                          {option.rutFormatted}
                        </span>
                      </span>
                    </span>
                    <span className="shrink-0 tabular-nums text-[10px] text-theme-text-muted">
                      ({option.invoiceCount})
                    </span>
                  </button>
                )
              })
            )}
          </div>
        </div>
      )}
    </div>
  )
}
