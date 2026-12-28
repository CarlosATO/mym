'use client'

import { createContext, useContext } from 'react'
import type { ModuleNavItem } from './module-shell-types'

export type ModuleSubItemSelection = {
  subItem: ModuleNavItem
  href: string
  pathname: string
}

export type ModuleSubItemSelectHandler = (selection: ModuleSubItemSelection) => boolean

type ModuleSubItemSelectContextValue = {
  register: (handler: ModuleSubItemSelectHandler) => () => void
}

export const ModuleSubItemSelectContext = createContext<ModuleSubItemSelectContextValue | null>(null)

export function useModuleSubItemSelectRegister() {
  const context = useContext(ModuleSubItemSelectContext)
  return context?.register ?? null
}
