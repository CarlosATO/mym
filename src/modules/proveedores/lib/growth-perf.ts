/** Métricas optativas: únicamente contadores y tiempos, sin contenido de registros. */
export function createGrowthPerf(enabled: boolean, operation: string) {
  const started = performance.now();
  const heapStart = enabled ? process.memoryUsage().heapUsed : 0;
  let queries = 0, pages = 0, batches = 0, rows = 0, bytes = 0, queryMs = 0, aggregationMs = 0;
  const measure = async <T>(fn: () => PromiseLike<T>): Promise<T> => {
    if (!enabled) return await fn();
    queries++;
    const start = performance.now();
    try { return await fn(); } finally { queryMs += performance.now() - start; }
  };
  const fetchAll = async <T>(qb: unknown, pageSize = 1000): Promise<T[]> => {
    if (enabled) batches++;
    const result: T[] = [];
    const runner = qb as { range: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }> };
    for (let offset = 0; ; offset += pageSize) {
      if (enabled) pages++;
      const { data, error } = await measure(() => runner.range(offset, offset + pageSize - 1));
      if (error) throw new Error(`Error fetching page at offset ${offset}: ${error.message}`);
      if (!data?.length) break;
      if (enabled) { rows += data.length; bytes += Buffer.byteLength(JSON.stringify(data)); }
      result.push(...data);
      if (data.length < pageSize) break;
    }
    return result;
  };
  const aggregate = <T>(fn: () => T): T => {
    if (!enabled) return fn();
    const start = performance.now();
    try { return fn(); } finally { aggregationMs += performance.now() - start; }
  };
  const finish = () => {
    if (enabled) console.info("[growth-perf]", JSON.stringify({ operation, measuredCallsIncludingAuth: queries, batches, pages, rows, estimatedPageJsonBytes: bytes, measuredCallMs: Math.round(queryMs), viewAggregationMs: Math.round(aggregationMs), totalMs: Math.round(performance.now() - started), processHeapStartBytes: heapStart, processHeapEndBytes: process.memoryUsage().heapUsed }));
  };
  return { measure, fetchAll, aggregate, finish };
}
