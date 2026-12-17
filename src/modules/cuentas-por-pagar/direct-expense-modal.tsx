'use client'

import { ReceiptText } from 'lucide-react'
import { DirectExpenseEntryForm } from './service-invoice-form'

export function DirectExpenseModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean
  onClose: () => void
  onCreated: (data: {
    invoiceId: string
    status: 'PENDING' | 'PAID'
    idempotentReplay: boolean
  }) => void
}) {
  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-xl border border-theme-border bg-theme-surface p-4 shadow-xl">
        <div className="mb-3 flex items-center gap-2 border-b border-theme-border pb-2.5">
          <ReceiptText className="h-4 w-4 text-sky-600 dark:text-sky-400" />
          <h2 className="text-sm font-bold text-theme-text">
            Nuevo gasto directo
          </h2>
        </div>
        <DirectExpenseEntryForm
          variant="modal"
          onCancel={onClose}
          onSuccess={data => {
            onCreated({
              invoiceId: data.invoiceId,
              status: data.status,
              idempotentReplay: data.idempotentReplay,
            })
            onClose()
          }}
        />
      </div>
    </div>
  )
}
