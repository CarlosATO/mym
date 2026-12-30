'use client'

import { useState } from 'react'
import { Banknote, Landmark, Scale, TrendingUp } from 'lucide-react'
import { cn } from '@/lib/utils'
import { SaldosMovimientosTab } from './components/saldos-movimientos-tab'
import { EfectivoDepositarTab } from './components/efectivo-depositar-tab'
import { OtrosIngresosTab } from './components/otros-ingresos-tab'
import { ConciliacionBancariaTab } from './components/conciliacion-bancaria-tab'

type BankTab = 'SALDOS' | 'EFECTIVO' | 'INCOME' | 'CONCILIACION'

const TABS: Array<{
  id: BankTab
  label: string
  icon: typeof Landmark
}> = [
  { id: 'SALDOS', label: 'Saldos y movimientos', icon: Landmark },
  { id: 'EFECTIVO', label: 'Efectivo por depositar', icon: Banknote },
  { id: 'INCOME', label: 'Otros ingresos', icon: TrendingUp },
  { id: 'CONCILIACION', label: 'Conciliación bancaria', icon: Scale },
]

export function BancoWorkspace({ cacheScope }: { cacheScope: string }) {
  const [activeTab, setActiveTab] = useState<BankTab>('SALDOS')

  return (
    <div className="flex min-h-[calc(100dvh-7.5rem)] min-w-0 flex-col gap-3 p-3 lg:p-4">
      <header className="flex flex-col gap-2.5">
        <div>
          <h1 className="text-base font-bold leading-tight text-theme-text">Banco / Conciliación</h1>
          <p className="mt-0.5 text-xs text-theme-text-muted">
            Control de Efectivo sobre facturas y boletas Bsale e ingresos directos a cuentas bancarias. Saldos y conciliación pendientes de configurar.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2" role="tablist" aria-label="Secciones de Banco">
          {TABS.map(tab => {
            const Icon = tab.icon
            const active = activeTab === tab.id
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={cn(
                  'inline-flex h-9 items-center gap-2 rounded-lg border px-3.5 text-xs font-bold transition-colors',
                  active
                    ? 'border-theme-accent bg-theme-accent text-white'
                    : 'border-theme-border bg-theme-surface text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text',
                )}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
              </button>
            )
          })}
        </div>
      </header>

      <div className="min-h-0 flex-1">
        {activeTab === 'SALDOS' && <SaldosMovimientosTab cacheScope={cacheScope} />}
        {activeTab === 'EFECTIVO' && <EfectivoDepositarTab cacheScope={cacheScope} />}
        {activeTab === 'INCOME' && <OtrosIngresosTab cacheScope={cacheScope} />}
        {activeTab === 'CONCILIACION' && <ConciliacionBancariaTab />}
      </div>
    </div>
  )
}
