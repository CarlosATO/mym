import type { LucideIcon } from 'lucide-react'

interface BankEmptyStateProps {
  icon: LucideIcon
  title: string
  description: string
}

export function BankEmptyState({
  icon: Icon,
  title,
  description,
}: BankEmptyStateProps) {
  return (
    <div className="flex min-h-[320px] flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-theme-border bg-theme-surface px-6 py-16 text-center">
      <span className="flex h-11 w-11 items-center justify-center rounded-full bg-theme-text/[0.04] text-theme-text-muted">
        <Icon className="h-5 w-5" />
      </span>
      <h2 className="text-sm font-bold text-theme-text">{title}</h2>
      <p className="max-w-lg text-xs leading-5 text-theme-text-muted">{description}</p>
      <span className="mt-1 rounded-full border border-amber-300/70 bg-amber-50 px-2.5 py-1 text-[10px] font-bold uppercase tracking-wide text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/20 dark:text-amber-200">
        Pendiente de configurar
      </span>
    </div>
  )
}
