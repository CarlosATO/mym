import { PreparationBoardSkeletonV2 } from '@/modules/logistica/preparacion-pedidos-v2/preparation-v2-skeleton'

export default function PreparacionV2Loading() {
  return (
    <div className="flex h-[calc(100vh-110px)] w-full flex-col overflow-hidden bg-[#EFE9E1] text-[#322D29]">
      <div className="flex-none border-b border-[#D1C7BD] bg-[#FCFBF9] px-3 py-2 sm:px-4">
        <div className="flex items-center gap-2">
          <span className="preparation-skeleton block h-8 w-28 rounded-lg" />
          <span className="preparation-skeleton block h-8 w-24 rounded-lg" />
          <span className="preparation-skeleton ml-auto block h-8 w-44 rounded-lg" />
          <span className="preparation-skeleton block h-8 w-20 rounded-lg" />
        </div>
      </div>
      <PreparationBoardSkeletonV2 className="flex-1" />
    </div>
  )
}
