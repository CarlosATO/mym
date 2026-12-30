'use client'

import { Scale } from 'lucide-react'
import { BankEmptyState } from './bank-empty-state'

export function ConciliacionBancariaTab() {
  return (
    <BankEmptyState
      icon={Scale}
      title="Conciliación bancaria pendiente de configurar"
      description="Aquí se mostrarán los períodos, cartolas y diferencias de conciliación cuando conectemos las fuentes de datos de Banco."
    />
  )
}
