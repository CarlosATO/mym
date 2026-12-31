'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { Check, Loader2, Plus, Search } from 'lucide-react'
import { erpInputClass } from '@/lib/form-styles'
import { cn } from '@/lib/utils'
import type { DirectExpenseCategoryOption } from './direct-expense-utils'

export type CreateDirectExpenseCategoryResult =
  | { ok: true; category: DirectExpenseCategoryOption; created: boolean }
  | { ok: false; error: string }

interface DirectExpenseCategoryComboboxProps {
  id?: string
  value: string
  categories: DirectExpenseCategoryOption[]
  onChange: (code: string) => void
  onCreate: (label: string) => Promise<CreateDirectExpenseCategoryResult>
  disabled?: boolean
  className?: string
}

function normalizeSearchText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

export function DirectExpenseCategoryCombobox({
  id = 'cxp-gd-category',
  value,
  categories,
  onChange,
  onCreate,
  disabled = false,
  className,
}: DirectExpenseCategoryComboboxProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const selected = categories.find(category => category.code === value) ?? null
  const trimmedQuery = query.replace(/\s+/g, ' ').trim()
  const normalizedQuery = normalizeSearchText(trimmedQuery)

  const filtered = useMemo(() => {
    if (!normalizedQuery) return categories
    return categories.filter(category => {
      const haystack = normalizeSearchText(`${category.label} ${category.code}`)
      return haystack.includes(normalizedQuery)
    })
  }, [categories, normalizedQuery])

  const hasExactMatch = useMemo(() => {
    if (!normalizedQuery) return false
    return categories.some(
      category =>
        normalizeSearchText(category.label) === normalizedQuery ||
        normalizeSearchText(category.code) === normalizedQuery,
    )
  }, [categories, normalizedQuery])

  const canCreate = normalizedQuery.length > 0 && !hasExactMatch

  useEffect(() => {
    if (!open) return
    function handlePointerDown(event: MouseEvent) {
      if (
        containerRef.current &&
        !containerRef.current.contains(event.target as Node)
      ) {
        setOpen(false)
        setQuery('')
        setError(null)
      }
    }
    document.addEventListener('mousedown', handlePointerDown)
    return () => document.removeEventListener('mousedown', handlePointerDown)
  }, [open])

  function close() {
    if (creating) return
    setOpen(false)
    setQuery('')
    setError(null)
  }

  function handleSelect(code: string) {
    onChange(code)
    setOpen(false)
    setQuery('')
    setError(null)
  }

  async function handleCreate() {
    if (creating || disabled) return
    if (!trimmedQuery) return
    setCreating(true)
    setError(null)
    try {
      const result = await onCreate(trimmedQuery)
      if (!result.ok) {
        setError(result.error)
        return
      }
      onChange(result.category.code)
      setOpen(false)
      setQuery('')
      setError(null)
    } catch (createError) {
      setError(
        createError instanceof Error
          ? createError.message
          : 'No se pudo crear la categoría de gasto.',
      )
    } finally {
      setCreating(false)
    }
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
      return
    }
    if (event.key === 'Tab') {
      setOpen(false)
      setQuery('')
      return
    }
    if (event.key === 'Enter') {
      if (creating) {
        event.preventDefault()
        return
      }
      if (!trimmedQuery) {
        setOpen(false)
        return
      }
      event.preventDefault()
      if (canCreate) {
        void handleCreate()
        return
      }
      if (filtered.length > 0) {
        handleSelect(filtered[0].code)
      } else {
        close()
      }
    }
  }

  return (
    <div ref={containerRef} className="relative w-full min-w-0">
      <div className="relative">
        <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-theme-text-muted" />
        <input
          id={id}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-controls={`${id}-listbox`}
          aria-autocomplete="list"
          autoComplete="off"
          disabled={disabled}
          value={open ? query : selected?.label ?? ''}
          placeholder={
            open
              ? selected
                ? `Buscar categoría… (${selected.label})`
                : 'Buscar o crear categoría…'
              : 'Buscar categoría…'
          }
          onFocus={() => {
            if (disabled) return
            setOpen(true)
            setQuery('')
            setError(null)
          }}
          onClick={() => {
            if (disabled) return
            if (!open) {
              setOpen(true)
              setQuery('')
              setError(null)
            }
          }}
          onChange={event => {
            setQuery(event.target.value)
            setOpen(true)
            setError(null)
          }}
          onKeyDown={handleKeyDown}
          className={cn(
            erpInputClass,
            'h-9 w-full pl-8 pr-8 text-xs font-medium',
            className,
          )}
        />
        {creating && (
          <Loader2 className="absolute right-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 animate-spin text-theme-text-muted" />
        )}
      </div>

      {open && !disabled && (
        <div
          id={`${id}-listbox`}
          role="listbox"
          className="absolute left-0 top-full z-50 mt-1 max-h-60 w-full min-w-[220px] max-w-[340px] overflow-y-auto rounded-lg border border-theme-border bg-theme-surface p-1 text-left text-theme-text shadow-xl ring-1 ring-theme-border/20"
        >
          {filtered.length === 0 && !canCreate && (
            <div className="px-2.5 py-2 text-[11px] font-medium text-theme-text-muted">
              Sin categorías coincidentes
            </div>
          )}

          {filtered.map(option => {
            const active = option.code === value
            return (
              <button
                key={option.code}
                type="button"
                role="option"
                aria-selected={active}
                onMouseDown={event => event.preventDefault()}
                onClick={() => handleSelect(option.code)}
                className={cn(
                  'flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-[11.5px] transition-colors',
                  active
                    ? 'bg-theme-surface-hover font-semibold text-theme-text'
                    : 'font-medium text-theme-text hover:bg-theme-surface-hover',
                )}
              >
                <span className="min-w-0 truncate">{option.label}</span>
                {active && <Check className="h-3.5 w-3.5 shrink-0" />}
              </button>
            )
          })}

          {canCreate && (
            <button
              type="button"
              onMouseDown={event => event.preventDefault()}
              onClick={() => void handleCreate()}
              disabled={creating}
              className="mt-1 flex w-full items-center gap-1.5 rounded-md border-t border-theme-border px-2.5 py-2 text-left text-[11.5px] font-semibold text-theme-accent transition-colors hover:bg-theme-accent/10 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {creating ? (
                <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              ) : (
                <Plus className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="min-w-0 truncate">
                Crear categoría &quot;{trimmedQuery}&quot;
              </span>
            </button>
          )}

          {error && (
            <p className="px-2.5 pb-1.5 pt-1 text-[10.5px] leading-snug text-red-600 dark:text-red-400">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
