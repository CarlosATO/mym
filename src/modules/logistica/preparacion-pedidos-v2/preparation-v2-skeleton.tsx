const SKELETON_COLUMN_WIDTHS = [
  'w-[300px]',
  'w-[300px]',
  'w-[300px]',
  'w-[300px]',
  'w-[300px]',
  'w-[300px]',
  'w-[300px]',
]

const SKELETON_CARD_COUNTS = [3, 3, 2, 1, 1, 2, 1]

function SkeletonBlock({ className = '' }: { className?: string }) {
  return <span aria-hidden="true" className={`preparation-skeleton block rounded-md ${className}`} />
}

export function PreparationKpiSkeleton() {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" aria-hidden="true">
      {[0, 1, 2, 3].map(index => (
        <div key={index} className="rounded-xl border border-[#DDD4CA]/80 bg-white/85 px-3 py-2">
          <SkeletonBlock className="h-2 w-16" />
          <SkeletonBlock className="mt-2 h-4 w-24 max-w-[72%]" />
          <SkeletonBlock className="mt-1.5 h-2 w-20 max-w-[60%]" />
        </div>
      ))}
    </div>
  )
}

export function PreparationBoardSkeletonV2({ className = '' }: { className?: string }) {
  return (
    <div
      role="status"
      aria-label="Cargando tablero de Preparación V2"
      className={`relative flex h-full w-full flex-col overflow-hidden bg-[#EFE9E1] ${className}`}
    >
      <div className="pointer-events-none flex h-full w-max min-w-full items-stretch gap-3 overflow-hidden p-3 pr-4">
        {SKELETON_COLUMN_WIDTHS.map((width, columnIndex) => {
          const cardCount = SKELETON_CARD_COUNTS[columnIndex] ?? 2
          return (
            <section
              key={columnIndex}
              aria-hidden="true"
              className={`flex h-full ${width} min-w-[300px] max-w-[300px] shrink-0 flex-col overflow-hidden rounded-xl border border-[#DDD4CA]/80 bg-[#F8F5F1]/85 shadow-xs`}
            >
              <div className="flex-none border-b border-[#DDD4CA]/70 bg-white/85 px-2.5 py-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <SkeletonBlock className="h-2 w-2 rounded-full" />
                    <SkeletonBlock className="h-2.5 w-24" />
                  </div>
                  <SkeletonBlock className="h-4 w-5 rounded-full" />
                </div>
                <SkeletonBlock className="mt-2 h-2 w-20" />
              </div>
              <div className="flex-1 space-y-2 overflow-hidden p-2">
                {Array.from({ length: cardCount }).map((_, cardIndex) => (
                  <div
                    key={cardIndex}
                    className="rounded-lg border border-[#DDD4CA]/70 bg-white/90 px-2.5 py-2 shadow-xs"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <SkeletonBlock className="h-3 w-20" />
                      <SkeletonBlock className="h-2.5 w-10" />
                    </div>
                    <SkeletonBlock className="mt-2 h-2.5 w-4/5" />
                    <SkeletonBlock className="mt-1.5 h-2 w-3/5" />
                    <div className="mt-2 flex items-center justify-between gap-2">
                      <SkeletonBlock className="h-2 w-24" />
                      <SkeletonBlock className="h-3 w-16" />
                    </div>
                  </div>
                ))}
                {cardCount < 3 && (
                  <div className="flex min-h-[56px] items-center justify-center rounded-md border border-dashed border-[#DDD4CA]/70 bg-white/35">
                    <SkeletonBlock className="h-2 w-16" />
                  </div>
                )}
              </div>
            </section>
          )
        })}
      </div>
      <span className="sr-only">Cargando tablero V2…</span>
    </div>
  )
}
