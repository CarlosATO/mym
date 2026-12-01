import { RouteGuideStatusBadge } from './route-guide-badges';
import { formatCurrency, formatDate } from '../utils/route-guide-formatters';
import { Trash2 } from 'lucide-react';
import type { RouteGuideProfitabilitySummaryV1 } from '@/app/actions/logistica/guias-ruta';
import { formatCoveragePercent } from '../utils/profitability-v1-display';
import type { RouteGuideSearchMatch } from '../utils/route-guide-search';

interface RouteGuidesTrayTableProps {
  guides: any[];
  onSelectGuide: (id: string) => void;
  onDeleteGuide: (id: string, guideNumber: string) => void;
  profitabilityByGuide: Record<string, RouteGuideProfitabilitySummaryV1 | null>;
  searchQuery?: string;
  onClearSearch?: () => void;
}

function formatPercent(value: number | null | undefined): string {
  if (value === null || value === undefined) return '—';
  return `${new Intl.NumberFormat('es-CL', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value)}%`;
}

export function RouteGuidesTrayTable({ guides, onSelectGuide, onDeleteGuide, profitabilityByGuide, searchQuery, onClearSearch }: RouteGuidesTrayTableProps) {
  const activeSearch = searchQuery?.trim() ?? '';
  if (guides.length === 0) {
    return (
      <div className="bg-theme-surface border border-theme-border rounded-2xl p-12 text-center shadow-sm">
        <p className="text-theme-text-muted mb-2">
          {activeSearch
            ? `No se encontraron guías de ruta para "${activeSearch}"`
            : 'No se encontraron guías de ruta'}
        </p>
        <p className="text-sm text-theme-text-muted/70">
          {activeSearch
            ? 'No hay coincidencias por guía, factura, cliente, RUT, ruta, conductor o patente.'
            : 'Crea una nueva guía para comenzar.'}
        </p>
        {activeSearch && onClearSearch && (
          <button
            type="button"
            onClick={onClearSearch}
            className="mt-4 inline-flex items-center gap-1.5 rounded-xl border border-theme-border px-3 py-1.5 text-xs font-semibold text-theme-text hover:bg-theme-text/5 transition-colors"
          >
            Limpiar búsqueda
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-theme-border bg-theme-surface shadow-sm overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-sm text-left border-collapse">
          <thead className="sticky top-0 z-10 bg-theme-surface border-b border-theme-border text-xs text-theme-text-muted/70 uppercase tracking-wider">
            <tr>
              <th className="px-4 py-4 font-medium">N° Guía</th>
              <th className="px-4 py-4 font-medium">Fecha</th>
              <th className="px-4 py-4 font-medium">Ruta / Vehículo</th>
              <th className="px-4 py-4 font-medium">Conductor</th>
              <th className="px-4 py-4 font-medium text-right">Facturas</th>
              <th className="px-4 py-4 font-medium text-right">Monto Total</th>
              <th className="px-4 py-4 font-medium">Rentabilidad V1</th>
              <th className="px-4 py-3 font-medium text-center">Estado</th>
              <th className="px-4 py-3 font-medium text-center w-12"></th>
            </tr>
          </thead>
          <tbody>
            {guides.map(guide => (
              <tr 
                key={guide.id} 
                onClick={() => onSelectGuide(guide.id)}
                className="border-b border-theme-border transition-colors hover:bg-theme-text/5 cursor-pointer text-xs"
              >
                <td className="py-3 px-4 font-mono font-semibold text-theme-accent whitespace-nowrap">
                  <div>{guide.guide_number}</div>
                  {(() => {
                    const match = guide.search_match as RouteGuideSearchMatch | undefined;
                    if (!match) return null;
                    if (match.matched_invoices.length > 0) {
                      const topMatches = match.matched_invoices.slice(0, 2);
                      const remaining = match.matched_invoices.length - topMatches.length;
                      return (
                        <div className="mt-1 space-y-0.5 font-sans font-normal text-[10px] leading-tight text-theme-text-muted max-w-[250px]">
                          {topMatches.map((item, idx) => (
                            <div key={`${item.invoice_number}-${idx}`} className="truncate" title={`Fac. ${item.invoice_number} · ${item.customer_name}${item.customer_rut ? ` (${item.customer_rut})` : ''}`}>
                              <span className={item.exact_invoice ? 'font-semibold text-theme-accent' : 'font-medium text-theme-text'}>
                                Fac. {item.invoice_number}
                              </span>
                              <span> · {item.customer_name}</span>
                              {item.customer_rut && match.matched_fields.includes('customer_rut') && (
                                <span className="text-theme-text-muted/80"> · {item.customer_rut}</span>
                              )}
                            </div>
                          ))}
                          {remaining > 0 && (
                            <div className="text-[9px] text-theme-text-muted/70">+{remaining} coincidencia{remaining === 1 ? '' : 's'} más</div>
                          )}
                        </div>
                      );
                    }
                    if (match.matched_plate) {
                      return (
                        <div className="mt-1 font-sans font-normal text-[10px] text-theme-text-muted">
                          Patente {match.matched_plate}
                        </div>
                      );
                    }
                    if (match.matched_communes.length > 0) {
                      return (
                        <div className="mt-1 font-sans font-normal text-[10px] text-theme-text-muted truncate max-w-[220px]">
                          Localidad: {match.matched_communes.slice(0, 2).join(', ')}
                        </div>
                      );
                    }
                    return null;
                  })()}
                </td>
                <td className="py-3 px-4 font-medium text-theme-text whitespace-nowrap">
                  {formatDate(guide.guide_date)}
                </td>
                <td className="py-3 px-4">
                  <p className="text-theme-text">{guide.route_name_snapshot}</p>
                  <p className="text-theme-text-muted/70 text-xs">{guide.vehicle_name_snapshot}</p>
                </td>
                <td className="py-3 px-4 text-theme-text">
                  {guide.driver_name_snapshot}
                </td>
                <td className="py-3 px-4 text-right text-theme-text">
                  {guide.total_invoices}
                </td>
                <td className="py-3 px-4 text-right font-medium text-theme-text">
                  {formatCurrency(guide.total_amount)}
                </td>
                <td className="py-2 px-4 min-w-[230px]" onClick={event => event.stopPropagation()}>
                  {(() => {
                    const hasProfitability = Object.prototype.hasOwnProperty.call(profitabilityByGuide, guide.id);
                    const profitability = profitabilityByGuide[guide.id];
                    if (!hasProfitability) {
                      return <span className="text-[10px] text-theme-text-muted/60">Cargando…</span>;
                    }
                    if (!profitability) return <span className="text-[10px] text-theme-text-muted/60">No disponible</span>;
                    const statusLabel = profitability.cost_status === 'COMPLETE'
                      ? 'Cobertura 100%'
                      : profitability.cost_status === 'PARTIAL'
                         ? `Parcial · ${formatCoveragePercent(profitability.cost_coverage_pct, profitability.cost_status)}`
                        : 'Sin costo disponible';
                    return (
                      <div className="space-y-1 text-[10px] tabular-nums">
                        <div className="grid grid-cols-3 gap-x-3 text-theme-text-muted">
                          <span>Venta <strong className="text-theme-text">{formatCurrency(profitability.sales_net_total)}</strong></span>
                          <span>Costo <strong className="text-theme-text">{formatCurrency(profitability.last_purchase_cost_total)}</strong></span>
                          <span>Utilidad <strong className="text-theme-text">{formatCurrency(profitability.estimated_gross_profit)}</strong></span>
                        </div>
                        <div className="flex items-center gap-3 text-theme-text-muted">
                          <span>Margen <strong className="text-theme-text">{formatPercent(profitability.estimated_margin_pct)}</strong></span>
                          <span className="rounded-full border border-theme-accent/20 bg-theme-accent/5 px-1.5 py-0.5 font-semibold text-theme-accent">{statusLabel}</span>
                        </div>
                      </div>
                    );
                  })()}
                </td>
                <td className="py-3 px-4 text-center">
                  <RouteGuideStatusBadge status={guide.status} />
                  {(guide.error_count > 0 || guide.duplicate_count > 0) && guide.status === 'DRAFT' && (
                    <div className="text-[9px] text-red-500 mt-1 font-bold">Con errores</div>
                  )}
                </td>
                <td className="py-3 px-4 text-center">
                  {guide.status === 'DRAFT' && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteGuide(guide.id, guide.guide_number);
                      }}
                      className="p-2 text-theme-text-muted hover:text-red-500 rounded-lg hover:bg-red-500/10 transition-colors"
                      title="Eliminar borrador"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
