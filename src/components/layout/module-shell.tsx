'use client'

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { Menu } from 'lucide-react'
import { getActiveCompany, type Company } from '@/app/actions/companies'
import { cn } from '@/lib/utils'
import { ModuleSidebar } from './module-sidebar'
import { ModuleSubItemSelectContext, type ModuleSubItemSelectHandler } from './module-shell-subnav-context'
import { resolveSidebarState, type ViewportMode } from './module-sidebar-state'
import { financialThemeStyle } from './theme-variants'
import {
  buildNavHref,
  isVisible,
  matchesActive,
  type BreadcrumbValue,
  type ModuleIdentity,
  type ModuleNavigation,
  type ModuleNavItem,
  type NavigationLocation,
  type SurfaceMode,
} from './module-shell-types'
import { usePathname, useSearchParams } from 'next/navigation'

type ModuleShellProps = {
  children: React.ReactNode
  identity: ModuleIdentity
  navigation: ModuleNavigation
  profile: { nombre: string; apellido: string; email: string; roles: { name: string } }
  activeCompany?: Company | null
  legacySidebarStorageKey?: string
  permissions?: string[]
  pageTitle: string
  breadcrumb: BreadcrumbValue
  surfaceMode?: SurfaceMode
  showPortalLink?: boolean
  topbarVariant?: 'default' | 'module'
  sidebarVariant?: 'default' | 'financial'
  themeVariant?: 'default' | 'financial'
  hideSidebar?: boolean
  breadcrumbAccessoryId?: string
  onSubItemSelect?: ModuleSubItemSelectHandler
}

const STORAGE_KEY = 'mym:erp-sidebar-collapsed'
const LEGACY_STORAGE_KEY = 'mym:wms-sidebar-collapsed'
const PREFERENCE_EVENT = 'mym:sidebar-preference-change'
const WIDE_VIEWPORT_QUERY = '(min-width: 1536px)'
const MOBILE_VIEWPORT_QUERY = '(max-width: 767px)'
const LOCATION_SEARCH_EVENT = 'mym:location-search-change'

function subscribeWindowSearch(onStoreChange: () => void) {
  if (typeof window === 'undefined') return () => undefined
  const handleChange = () => onStoreChange()
  window.addEventListener('popstate', handleChange)
  window.addEventListener(LOCATION_SEARCH_EVENT, handleChange)
  return () => {
    window.removeEventListener('popstate', handleChange)
    window.removeEventListener(LOCATION_SEARCH_EVENT, handleChange)
  }
}

export function ModuleShell({
  children,
  identity,
  navigation,
  profile,
  activeCompany: providedActiveCompany,
  legacySidebarStorageKey,
  permissions = [],
  pageTitle,
  breadcrumb,
  surfaceMode = 'standard',
  showPortalLink = false,
  topbarVariant = 'default',
  sidebarVariant = 'default',
  themeVariant = 'default',
  hideSidebar = false,
  breadcrumbAccessoryId,
  onSubItemSelect,
}: ModuleShellProps) {
  const pathname = usePathname()
  const searchParams = useSearchParams()
  const nextSearch = searchParams.toString()
  const subscribedSearch = useSyncExternalStore(
    subscribeWindowSearch,
    () => window.location.search.replace(/^\?/, ''),
    () => nextSearch,
  )
  // En cliente, cualquier re-render resuelve el breadcrumb contra la URL viva,
  // incluso si useSearchParams() de Next aún conserva el valor anterior.
  const effectiveSearch = typeof window === 'undefined'
    ? subscribedSearch
    : window.location.search.replace(/^\?/, '')
  const effectiveSearchParams = useMemo(() => new URLSearchParams(effectiveSearch), [effectiveSearch])
  const [loadedActiveCompany, setLoadedActiveCompany] = useState<Company | null>(null)
  const collapsed = useSidebarCollapsedPreference(legacySidebarStorageKey)
  const [temporaryExpanded, setTemporaryExpanded] = useState(false)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [railOpen, setRailOpen] = useState(true)
  const [openSubPanelId, setOpenSubPanelId] = useState<string | null>(null)
  const subItemHandlerRef = useRef<ModuleSubItemSelectHandler | null>(null)
  const registerSubItemHandler = useCallback((handler: ModuleSubItemSelectHandler) => {
    subItemHandlerRef.current = handler
    return () => {
      if (subItemHandlerRef.current === handler) subItemHandlerRef.current = null
    }
  }, [])
  const subItemContextValue = useMemo(() => ({ register: registerSubItemHandler }), [registerSubItemHandler])
  const handleSubItemSelect = useCallback((selection: { subItem: ModuleNavItem; href: string; pathname: string }) => {
    const targetPathname = selection.href.split(/[?#]/)[0]
    if (targetPathname !== pathname) return false
    const handler = subItemHandlerRef.current ?? onSubItemSelect
    if (!handler) return false
    return handler({ ...selection, pathname })
  }, [pathname, onSubItemSelect])
  const isWideViewport = useViewportQuery(WIDE_VIEWPORT_QUERY)
  const isMobileViewport = useViewportQuery(MOBILE_VIEWPORT_QUERY)
  const viewport: ViewportMode = isMobileViewport ? 'mobile' : isWideViewport ? 'wide' : 'medium'
  const navigationKey = `${pathname}|${viewport}`
  const [lastNavigationKey, setLastNavigationKey] = useState(navigationKey)

  if (navigationKey !== lastNavigationKey) {
    setLastNavigationKey(navigationKey)
    setTemporaryExpanded(false)
    setMobileOpen(false)
  }

  const sidebarState = resolveSidebarState({
    viewport,
    desktopCollapsed: collapsed,
    temporaryExpanded,
    mobileOpen,
  })
  const mobileDrawerOpen = !hideSidebar && viewport === 'mobile' && mobileOpen
  const mediumOverlayOpen = false && !hideSidebar && viewport === 'medium' && sidebarState.overlay
  const legacyPaddingContract = sidebarState.reserveCollapsed ? 'md:pl-[92px]' : 'md:pl-[268px]'

  useEffect(() => {
    if (providedActiveCompany === undefined) getActiveCompany().then(setLoadedActiveCompany)
  }, [providedActiveCompany])

  useEffect(() => {
    function handleTopbarToggle() {
      if (viewport === 'mobile') {
        setMobileOpen(value => !value)
      } else {
        setOpenSubPanelId(null)
        setRailOpen(value => !value)
      }
    }
    window.addEventListener('mym:topbar-toggle-sidebar', handleTopbarToggle)
    return () => window.removeEventListener('mym:topbar-toggle-sidebar', handleTopbarToggle)
  }, [viewport])

  useEffect(() => {
    if (!temporaryExpanded && !mobileOpen && !openSubPanelId) return
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      setTemporaryExpanded(false)
      setMobileOpen(false)
      setOpenSubPanelId(null)
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [temporaryExpanded, mobileOpen, openSubPanelId])

  const location: NavigationLocation = { pathname, searchParams: effectiveSearchParams }
  const resolvedBreadcrumb = typeof breadcrumb === 'function' ? breadcrumb(location) : breadcrumb
  const activeCompany = providedActiveCompany === undefined ? loadedActiveCompany : providedActiveCompany
  const openSubPanelItem = findVisibleSubPanelItem(navigation, openSubPanelId, permissions)
  const visibleSubPanelItems = openSubPanelItem ? getVisibleSubItems(openSubPanelItem, permissions) : []
  const subPanelTitle = openSubPanelItem?.subPanelTitle ?? openSubPanelItem?.label ?? ''
  const showSubPanel = Boolean(openSubPanelItem) && !hideSidebar && railOpen && viewport !== 'mobile'

  // Notifica al AppTopbar persistente (en DashboardLayoutClient) el estado del sidebar.
  useEffect(() => {
    window.dispatchEvent(
      new CustomEvent('mym:sidebar-change', {
        detail: {
          collapsed: hideSidebar ? false : sidebarState.reserveCollapsed,
          overlay: hideSidebar ? false : sidebarState.overlay,
          open: hideSidebar ? false : viewport === 'mobile' ? mobileOpen : railOpen,
        },
      })
    )
  }, [hideSidebar, sidebarState.reserveCollapsed, sidebarState.overlay, viewport, mobileOpen, railOpen])

  function closeOverlays() {
    setTemporaryExpanded(false)
    setMobileOpen(false)
  }

  function handleSidebarItemClick(item: ModuleNavItem) {
    if (getVisibleSubItems(item, permissions).length === 0) {
      setOpenSubPanelId(null)
      return
    }
    setOpenSubPanelId(current => current === item.id ? null : item.id)
  }

  function toggleSidebar() {
    setOpenSubPanelId(null)
    setRailOpen(value => !value)
    if (viewport === 'wide') {
      window.localStorage.setItem(STORAGE_KEY, String(!collapsed))
      window.dispatchEvent(new Event(PREFERENCE_EVENT))
      return
    }

    if (viewport === 'mobile') {
      setMobileOpen(value => !value)
      return
    }

    setTemporaryExpanded(value => !value)
  }

  if (!activeCompany) return <div className="min-h-screen bg-theme-bg" />

  const mainContent = (
    <main
      onPointerDownCapture={openSubPanelId ? () => setOpenSubPanelId(null) : undefined}
      className={cn(
        'min-w-0 px-4 py-4 md:px-6 md:py-5 transition-all',
        !hideSidebar && railOpen && 'md:min-h-[calc(100vh-3rem)] md:rounded-tl-2xl md:border-l md:border-t md:border-theme-border/70 md:bg-theme-surface/50'
      )}
    >
      <div className="mb-3 flex min-w-0 items-center gap-2 px-1 text-[11px] text-theme-text-muted">
        {resolvedBreadcrumb.map((part, index) => <span key={`${part}-${index}`} className={cn(breadcrumbAccessoryId && 'shrink-0 whitespace-nowrap', index === resolvedBreadcrumb.length - 1 ? 'font-semibold text-theme-text' : 'text-theme-text-muted/70')}>{index > 0 && <span className="mr-2 text-theme-border">/</span>}{part}</span>)}
        {breadcrumbAccessoryId && <div id={breadcrumbAccessoryId} className="ml-auto min-w-0 flex-1" />}
      </div>
      {surfaceMode === 'none' ? children : (
        <section className={cn('overflow-hidden rounded-[18px] border border-theme-border bg-theme-surface shadow-sm', surfaceMode === 'standard' ? 'min-h-[calc(100vh-7.5rem)]' : 'min-h-0')}>
          {children}
        </section>
      )}
    </main>
  )

  return (
    <ModuleSubItemSelectContext.Provider value={subItemContextValue}>
      <div
        className="min-h-screen bg-theme-bg text-foreground"
        data-legacy-padding={legacyPaddingContract}
        style={themeVariant === 'financial' ? financialThemeStyle : undefined}
      >

        {mobileDrawerOpen && <button aria-label="Cerrar navegación" className="fixed inset-0 z-30 bg-theme-sidebar-bg/70 md:hidden" onClick={() => setMobileOpen(false)} />}
        {mediumOverlayOpen && <button aria-label="Cerrar navegación" className="fixed inset-0 z-30 bg-theme-sidebar-bg/50" onClick={() => setTemporaryExpanded(false)} />}

        {!hideSidebar && <ModuleSidebar
          identity={identity}
          navigation={navigation}
          expanded={sidebarState.expanded}
          railOpen={railOpen}
          mobileOpen={mobileDrawerOpen}
          mobileViewport={viewport === 'mobile'}
          permissions={permissions}
          variant={sidebarVariant}
          onToggle={toggleSidebar}
          onNavigate={closeOverlays}
          onItemClick={handleSidebarItemClick}
          onSubItemSelect={handleSubItemSelect}
        />}

        {showSubPanel && (
          <aside
            id="module-subpanel"
            aria-label={subPanelTitle ? `Opciones de ${subPanelTitle}` : 'Submenú'}
            className="hidden md:fixed md:left-[92px] md:top-12 md:z-30 md:flex md:h-[calc(100vh-3rem)] md:w-[216px] md:flex-col md:overflow-hidden md:rounded-2xl md:border md:border-theme-border/70 md:bg-theme-surface md:shadow-md motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-left-1 motion-safe:duration-150"
          >
            <div className="shrink-0 px-4 pb-1 pt-4">
              <p className="truncate text-[13px] font-semibold text-theme-text">
                {subPanelTitle}
              </p>
            </div>
            <nav aria-label={subPanelTitle || 'Submenú'} className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 pt-1">
              <div className="space-y-0.5">
                {visibleSubPanelItems.map(subItem => {
                  const subHref = buildNavHref(subItem.target, searchParams)
                  const subActive = matchesActive(location, subItem.active, subItem.target)
                  return (
                    <Link
                      key={subItem.id}
                      href={subHref}
                      onClick={(event) => {
                        setOpenSubPanelId(null)
                        const isPlainLeftClick =
                          event.button === 0 &&
                          !event.metaKey &&
                          !event.ctrlKey &&
                          !event.shiftKey &&
                          !event.altKey
                        if (!isPlainLeftClick) return
                        if (handleSubItemSelect({ subItem, href: subHref, pathname })) {
                          event.preventDefault()
                        }
                      }}
                      className={cn(
                        'block rounded-lg px-3 py-2 text-[12px] leading-snug transition-colors',
                        subActive
                          ? 'bg-sky-500/12 font-semibold text-sky-700 dark:bg-sky-400/15 dark:text-sky-300'
                          : 'font-medium text-theme-text-muted hover:bg-theme-text/5 hover:text-theme-text'
                      )}
                    >
                      {subItem.label}
                    </Link>
                  )
                })}
              </div>
            </nav>
          </aside>
        )}

        <div className={cn('pt-12 transition-[padding] duration-200', hideSidebar || !railOpen ? 'md:pl-0' : 'md:pl-[92px]')}>
          {!hideSidebar && <div className="flex h-11 items-center gap-3 border-b border-theme-border/70 bg-theme-surface/70 px-4 md:hidden">
            <button
              aria-label="Abrir navegación"
              aria-expanded={mobileDrawerOpen}
              aria-controls="module-sidebar"
              onClick={() => setMobileOpen(true)}
              className="rounded-md p-1.5 text-theme-text-muted hover:bg-theme-text/10 hover:text-theme-text focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-theme-accent"
            >
              <Menu className="h-5 w-5" />
            </button>
            <span className="text-sm font-semibold text-theme-text">{pageTitle}</span>
          </div>}
          {mainContent}
        </div>
      </div>
    </ModuleSubItemSelectContext.Provider>
  )
}

function useViewportQuery(query: string) {
  const subscribe = useCallback((onStoreChange: () => void) => {
    const mediaQuery = window.matchMedia(query)
    mediaQuery.addEventListener('change', onStoreChange)
    return () => mediaQuery.removeEventListener('change', onStoreChange)
  }, [query])

  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  )
}

function useSidebarCollapsedPreference(legacyStorageKey?: string) {
  const subscribe = useCallback((onStoreChange: () => void) => {
    function handleStorage(event: StorageEvent) {
      if (event.key === null || event.key === STORAGE_KEY || event.key === legacyStorageKey || event.key === LEGACY_STORAGE_KEY) {
        onStoreChange()
      }
    }
    window.addEventListener('storage', handleStorage)
    window.addEventListener(PREFERENCE_EVENT, onStoreChange)
    return () => {
      window.removeEventListener('storage', handleStorage)
      window.removeEventListener(PREFERENCE_EVENT, onStoreChange)
    }
  }, [legacyStorageKey])

  const getSnapshot = useCallback(
    () => readCollapsedPreference(legacyStorageKey),
    [legacyStorageKey],
  )

  return useSyncExternalStore(subscribe, getSnapshot, () => false)
}

function readCollapsedPreference(legacyStorageKey = LEGACY_STORAGE_KEY) {
  if (typeof window === 'undefined') return false
  const globalValue = window.localStorage.getItem(STORAGE_KEY)
  if (globalValue !== null) return globalValue === 'true' || globalValue === '1'
  const legacyValue = window.localStorage.getItem(legacyStorageKey)
  return legacyValue === 'true' || legacyValue === '1'
}

function getVisibleSubItems(item: ModuleNavItem, permissions: string[]) {
  return (item.subItems ?? []).filter(subItem => isVisible(subItem, permissions))
}

function findVisibleSubPanelItem(navigation: ModuleNavigation, itemId: string | null, permissions: string[]) {
  if (!itemId) return null
  const candidates = [
    ...(navigation.home ? [navigation.home] : []),
    ...(navigation.primaryAction ? [navigation.primaryAction] : []),
    ...navigation.groups.flatMap(group => group.items),
  ]
  const item = candidates.find(candidate => candidate.id === itemId)
  if (!item || !isVisible(item, permissions) || getVisibleSubItems(item, permissions).length === 0) return null
  return item
}
