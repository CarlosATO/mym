"use client";

import { useMemo, useState } from "react";
import type { GrowthTerritoryResult } from "@/modules/proveedores/lib/growth-territory";

const money = new Intl.NumberFormat("es-CL", { style: "currency", currency: "CLP", maximumFractionDigits: 0 });
const exactMoney = new Intl.NumberFormat("es-CL", { style: "currency", currency: "CLP", maximumFractionDigits: 2 });
const quantity = new Intl.NumberFormat("es-CL", { maximumFractionDigits: 2 });
const millions = new Intl.NumberFormat("es-CL", { maximumFractionDigits: 2 });
const monthLabel = (month: string) => new Intl.DateTimeFormat("es-CL", { month: "short", year: "2-digit", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));
const normalize = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase("es");
const shortMoney = (value: number) => {
  const amount = value / 1_000_000;
  return `${amount !== 0 && Math.abs(amount) < 0.01 ? (amount < 0 ? "−" : "") + "<0,01" : millions.format(amount)} M`;
};

export function GrowthCommercialCards({ data, commune, rangeFrom, rangeTo, status }: { data: GrowthTerritoryResult | null | undefined; commune?: string; rangeFrom: string; rangeTo: string; status?: string | null }) {
  const [sort, setSort] = useState<"net" | "units">("net");
  const [search, setSearch] = useState("");
  const products = useMemo(() => {
    const query = normalize(search.trim());
    return (data?.products ?? [])
      .filter(product => !query || normalize(product.sku).includes(query) || normalize(product.name).includes(query))
      .sort((a, b) => b[sort] - a[sort] || a.sku.localeCompare(b.sku, "es"));
  }, [data, search, sort]);
  const months = data?.months ?? [];
  const complete = months.filter((m): m is typeof m & { net: number } => !m.partial && m.net !== null);
  const best = complete.reduce<typeof complete[number] | null>((a, b) => !a || b.net > a.net ? b : a, null);
  const worst = complete.reduce<typeof complete[number] | null>((a, b) => !a || b.net < a.net ? b : a, null);
  const average = complete.length ? complete.reduce((sum, m) => sum + m.net, 0) / complete.length : null;
  const values = months.flatMap(m => m.net === null ? [] : [m.net]);
  const low = Math.min(0, ...values), high = Math.max(0, ...values), range = high - low || 1;
  const x = (i: number) => 80 + i * (900 / Math.max(1, months.length - 1));
  const y = (n: number) => 146 - ((n - low) / range) * 106;

  return <div className="grid min-h-0 gap-2 lg:h-full lg:grid-rows-[3fr_2fr]">
    <section className="flex min-h-[300px] min-w-0 flex-col overflow-hidden rounded-lg border border-theme-border bg-theme-surface/75 p-3 lg:min-h-0">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div><h2 className="text-sm font-bold text-theme-text">Ranking de productos{commune ? ` · ${commune}` : ''}</h2><p className="text-[11px] text-theme-text-muted">{rangeFrom} — {rangeTo} · venta neta sin IVA</p></div>
        <div role="group" aria-label="Ordenar ranking" className="flex rounded-md border border-theme-border p-0.5">{([['net', 'Monto'], ['units', 'Cantidad']] as const).map(([key, label]) => <button key={key} type="button" aria-pressed={sort === key} onClick={() => setSort(key)} className={`rounded px-2 py-1 text-xs font-semibold ${sort === key ? 'bg-theme-accent text-white' : 'text-theme-text-muted'}`}>{label}</button>)}</div>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <label className="flex min-w-[180px] flex-1 items-center gap-2 text-xs text-theme-text-muted">Buscar producto<input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="SKU o descripción" className="h-8 min-w-0 flex-1 rounded-md border border-theme-border bg-theme-bg px-2 text-[13px] text-theme-text" /></label>
        <span aria-live="polite" className="text-xs text-theme-text-muted">{data ? `${quantity.format(products.length)} de ${quantity.format(data.products.length)} productos` : "Sin datos"}</span>
      </div>
      <div className="mt-2 min-h-0 flex-1 overflow-auto"><table className="w-full text-left text-[13px] leading-tight"><thead className="sticky top-0 z-10 bg-theme-surface text-xs text-theme-text-muted"><tr><th scope="col" className="px-1.5 py-2">SKU</th><th scope="col" className="px-1.5 py-2">Descripción</th><th scope="col" className="px-1.5 py-2 text-right">Cantidad</th><th scope="col" className="px-1.5 py-2 text-right">Venta neta</th></tr></thead><tbody className="divide-y divide-theme-border/60">{products.map(p => <tr key={p.sku}><td className="whitespace-nowrap px-1.5 py-2 font-medium text-theme-text">{p.sku}</td><td className="max-w-[220px] truncate px-1.5 py-2 text-theme-text" title={p.name}>{p.name}</td><td className="whitespace-nowrap px-1.5 py-2 text-right tabular-nums text-theme-text">{quantity.format(p.units)}</td><td className="whitespace-nowrap px-1.5 py-2 text-right font-bold tabular-nums text-theme-text">{money.format(p.net)}</td></tr>)}</tbody></table>{!products.length && <p className="py-4 text-center text-xs text-theme-text-muted" role="status">{!data ? (status || 'Sin información disponible.') : data.products.length ? 'Sin productos para esta búsqueda.' : 'Sin movimientos observados.'}</p>}</div>
      <p className="mt-1 text-[10px] text-theme-text-muted">Desplácese para ver el ranking completo. Unidades comerciales sujetas a conciliación de NC{data?.uncertainCreditNoteLines ? `: ${quantity.format(data.uncertainCreditNoteLines)} líneas sin referencia suficiente` : ''}.</p>
    </section>
    <section className="flex min-h-[240px] min-w-0 flex-col rounded-lg border border-theme-border bg-theme-surface/75 p-3 lg:min-h-0"><h2 className="text-sm font-bold text-theme-text">Evolución de ventas netas{commune ? ` · ${commune}` : ''}</h2><p className="text-[11px] text-theme-text-muted">{rangeFrom} — {rangeTo} · millones de CLP sin IVA · * mes parcial</p>
      {data ? <><div className="min-h-[110px] min-w-0 flex-1 overflow-x-auto"><svg viewBox="0 0 1020 180" preserveAspectRatio="none" className="h-full min-h-[110px] w-full min-w-[850px] text-theme-text-muted" role="img" aria-label="Ventas netas mensuales en millones de pesos; meses sin movimientos observados no se representan como cero">
        {[0, 0.5, 1].map(t => <g key={t}><line x1="80" x2="980" y1={40 + t * 106} y2={40 + t * 106} stroke="currentColor" opacity="0.25" strokeDasharray="3 3"/><text x="72" y={44 + t * 106} textAnchor="end" fill="currentColor" fontSize="12">{shortMoney(high - t * range)}</text></g>)}
        {months.map((m, i) => m.net !== null && i > 0 && months[i - 1].net !== null ? <line key={`line-${m.month}`} x1={x(i - 1)} y1={y(months[i - 1].net!)} x2={x(i)} y2={y(m.net)} stroke="#249bd0" strokeWidth="2.5" /> : null)}
        {months.map((m, i) => <g key={m.month}>{m.net !== null && <g tabIndex={0} aria-label={`${monthLabel(m.month)}${m.partial ? ' parcial' : ''}: ${exactMoney.format(m.net)}, ${m.from} a ${m.to}`}><title>{`${monthLabel(m.month)}${m.partial ? ' (parcial)' : ''}: ${exactMoney.format(m.net)} · ${m.from} a ${m.to}`}</title><circle cx={x(i)} cy={y(m.net)} r="5" fill="#249bd0"/><text x={x(i)} y={y(m.net) - 9} textAnchor="middle" fill="currentColor" fontSize="12" fontWeight="600" stroke="var(--theme-surface, #fff)" strokeWidth="3" paintOrder="stroke">{shortMoney(m.net)}</text></g>}<text x={x(i)} y="171" textAnchor="middle" fill="currentColor" fontSize="12">{monthLabel(m.month)}{m.partial ? '*' : ''}</text></g>)}
      </svg></div><div className="grid grid-cols-3 gap-2 text-[11px] text-theme-text-muted">{[['Promedio mensual', average === null ? '—' : money.format(average)], ['Mejor mes', best ? `${monthLabel(best.month)} · ${money.format(best.net)}` : '—'], ['Menor mes', worst ? `${monthLabel(worst.month)} · ${money.format(worst.net)}` : '—']].map(([label, value]) => <div key={label}><strong className="block truncate text-[13px] text-theme-text" title={value}>{value}</strong>{label}</div>)}</div><p className="mt-1 text-[10px] text-theme-text-muted">Indicadores sobre meses completos con movimientos observados. Sin movimientos observados ≠ venta cero.</p></> : <p className="mt-4 text-xs text-theme-text-muted" role="status">{status || 'Sin información disponible.'}</p>}
    </section>
  </div>;
}
