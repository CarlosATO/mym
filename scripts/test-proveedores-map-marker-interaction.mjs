import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

test('marcadores del mapa soportan clic simple inmediato y doble clic sin consultas duplicadas', async () => {
  const panel = await readFile(
    new URL('../src/modules/proveedores/components/growth-panel.tsx', import.meta.url),
    'utf8',
  )
  const mapComp = await readFile(
    new URL('../src/modules/proveedores/components/growth-territory-map.tsx', import.meta.url),
    'utf8',
  )

  // MapLibre con OpenFreeMap Positron y fallback SVG automático ante fallo
  assert.ok(mapComp.includes('https://tiles.openfreemap.org/styles/positron'))
  assert.ok(mapComp.includes('setFailed(true)'))
  assert.ok(mapComp.includes('if (failed) {\n    return <>{fallback}</>;\n  }'))
  assert.ok(mapComp.includes('NavigationControl'))
  assert.ok(mapComp.includes('fitBounds'))

  // Clic simple inmediato (sin setTimeout) y doble clic sin zoom accidental ni consultas duplicadas
  assert.ok(mapComp.includes('if (event.detail > 1) return;'))
  assert.ok(mapComp.includes('event.stopPropagation();'))
  assert.ok(panel.includes('onSelectCommune={(communeKey) => {'))
  assert.ok(panel.includes('onDoubleClickCommune={(communeKey) => {'))
  assert.ok(panel.includes('openCommuneComparison(communeKey);'))

  // Botón alternativo conservado con el mismo manejador
  assert.ok(panel.includes('onClick={() => openCommuneComparison(active.key)}'))
  assert.ok(panel.includes('Ver detalle comercial'))

  // Deduplicación de apertura concurrente del modal
  assert.ok(panel.includes('if (comparison?.key === targetKey && comparison.loading) return;'))

  // Sin consultas adicionales a Supabase en el componente de mapa
  assert.equal(mapComp.includes('supabase'), false)
  assert.equal(mapComp.includes('getGrowthTerritory'), false)
})
