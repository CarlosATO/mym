"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Map as MapLibreMap, Marker } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { loadMapLibre } from "@/modules/rutas-inteligentes/maplibre-loader";

export interface GrowthMapCommune {
  key: string;
  name: string;
  buyers: number;
  recent: number;
  lat: number;
  lng: number;
}

interface GrowthTerritoryMapProps {
  communes: GrowthMapCommune[];
  selected: string | null;
  fitKey: string;
  onHoverCommune: (communeKey: string) => void;
  onLeaveCommune: () => void;
  onSelectCommune: (communeKey: string) => void;
  onDoubleClickCommune: (communeKey: string) => void;
  fallback: ReactNode;
}

const POSITRON_STYLE = "https://tiles.openfreemap.org/styles/positron";

function createMarkerSvg(commune: GrowthMapCommune, isSelected: boolean): SVGSVGElement {
  const r = 4 + Math.sqrt(commune.buyers) * 2.7;
  const pad = isSelected ? 7 : 3;
  const size = Math.ceil((r + pad) * 2);
  const cx = size / 2;
  const cy = size / 2;
  const ns = "http://www.w3.org/2000/svg";

  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", `0 0 ${size} ${size}`);
  svg.style.display = "block";
  svg.style.overflow = "visible";

  if (isSelected) {
    const ring = document.createElementNS(ns, "circle");
    ring.setAttribute("cx", String(cx));
    ring.setAttribute("cy", String(cy));
    ring.setAttribute("r", String(r + 5));
    ring.setAttribute("fill", "none");
    ring.setAttribute("stroke", "#f59e0b");
    ring.setAttribute("stroke-width", "4");
    svg.appendChild(ring);
  }

  const base = document.createElementNS(ns, "circle");
  base.setAttribute("cx", String(cx));
  base.setAttribute("cy", String(cy));
  base.setAttribute("r", String(r));
  base.setAttribute("fill", "#367bc3");
  svg.appendChild(base);

  if (commune.recent === commune.buyers && commune.buyers > 0) {
    const full = document.createElementNS(ns, "circle");
    full.setAttribute("cx", String(cx));
    full.setAttribute("cy", String(cy));
    full.setAttribute("r", String(r));
    full.setAttribute("fill", "#5cdd95");
    svg.appendChild(full);
  } else if (commune.recent > 0 && commune.buyers > 0) {
    const angle = (2 * Math.PI * commune.recent) / commune.buyers;
    const wedge = document.createElementNS(ns, "path");
    const x2 = cx + r * Math.sin(angle);
    const y2 = cy - r * Math.cos(angle);
    wedge.setAttribute(
      "d",
      `M${cx},${cy} L${cx},${cy - r} A${r},${r} 0 ${angle > Math.PI ? 1 : 0} 1 ${x2},${y2} Z`,
    );
    wedge.setAttribute("fill", "#5cdd95");
    svg.appendChild(wedge);
  }

  const border = document.createElementNS(ns, "circle");
  border.setAttribute("cx", String(cx));
  border.setAttribute("cy", String(cy));
  border.setAttribute("r", String(r));
  border.setAttribute("fill", "none");
  border.setAttribute("stroke", "#1e3842");
  border.setAttribute("stroke-width", "2");
  svg.appendChild(border);

  return svg;
}

export function GrowthTerritoryMap({
  communes,
  selected,
  fitKey,
  onHoverCommune,
  onLeaveCommune,
  onSelectCommune,
  onDoubleClickCommune,
  fallback,
}: GrowthTerritoryMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<MapLibreMap | null>(null);
  const libRef = useRef<typeof import("maplibre-gl") | null>(null);
  const markersRef = useRef<Marker[]>([]);
  const loadedRef = useRef(false);
  const lastFitKeyRef = useRef("");
  const [failed, setFailed] = useState(false);
  const [mapReady, setMapReady] = useState(false);

  const callbacksRef = useRef({
    onHoverCommune,
    onLeaveCommune,
    onSelectCommune,
    onDoubleClickCommune,
  });
  callbacksRef.current = {
    onHoverCommune,
    onLeaveCommune,
    onSelectCommune,
    onDoubleClickCommune,
  };

  useEffect(() => {
    if (failed || !containerRef.current || mapRef.current) return;
    let cancelled = false;

    void loadMapLibre()
      .then((library) => {
        if (cancelled || !containerRef.current) return;
        libRef.current = library;

        const map = new library.Map({
          container: containerRef.current,
          style: POSITRON_STYLE,
          center: [-71.5, -35.4],
          zoom: 6.2,
          attributionControl: { compact: true },
        });

        map.addControl(
          new library.NavigationControl({ showCompass: false }),
          "top-right",
        );

        map.on("load", () => {
          loadedRef.current = true;
        });

        map.on("error", () => {
          if (!loadedRef.current) {
            setFailed(true);
          }
        });

        mapRef.current = map;
        setMapReady(true);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });

    return () => {
      cancelled = true;
      for (const marker of markersRef.current) marker.remove();
      markersRef.current = [];
      mapRef.current?.remove();
      mapRef.current = null;
      loadedRef.current = false;
      setMapReady(false);
    };
  }, [failed]);

  useEffect(() => {
    const map = mapRef.current;
    const library = libRef.current;
    if (failed || !mapReady || !map || !library) return;

    for (const marker of markersRef.current) marker.remove();
    markersRef.current = [];

    for (const commune of communes) {
      const el = document.createElement("button");
      el.type = "button";
      el.setAttribute("aria-pressed", String(selected === commune.key));
      el.setAttribute(
        "aria-label",
        `${commune.name}: ${commune.buyers} compradores, ${commune.recent} primeras compras observadas recientes`,
      );
      el.title = `${commune.name}: ${commune.buyers} compradores · ${commune.recent} recientes`;
      el.className = "cursor-pointer border-0 bg-transparent p-0 focus:outline-none";
      el.appendChild(createMarkerSvg(commune, selected === commune.key));

      el.addEventListener("mouseenter", () =>
        callbacksRef.current.onHoverCommune(commune.key),
      );
      el.addEventListener("mouseleave", () =>
        callbacksRef.current.onLeaveCommune(),
      );
      el.addEventListener("click", (event) => {
        if (event.detail > 1) return;
        callbacksRef.current.onSelectCommune(commune.key);
      });
      el.addEventListener("dblclick", (event) => {
        event.preventDefault();
        event.stopPropagation();
        callbacksRef.current.onDoubleClickCommune(commune.key);
      });
      el.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          callbacksRef.current.onSelectCommune(commune.key);
        }
      });

      const marker = new library.Marker({ element: el, anchor: "center" })
        .setLngLat([commune.lng, commune.lat])
        .addTo(map);
      markersRef.current.push(marker);
    }

    if (lastFitKeyRef.current !== fitKey) {
      lastFitKeyRef.current = fitKey;
      if (communes.length === 1) {
        map.jumpTo({ center: [communes[0].lng, communes[0].lat], zoom: 9 });
      } else if (communes.length > 1) {
        const bounds = new library.LngLatBounds();
        for (const commune of communes) {
          bounds.extend([commune.lng, commune.lat]);
        }
        map.fitBounds(bounds, { padding: 36, maxZoom: 10, duration: 0 });
      } else {
        map.jumpTo({ center: [-71.5, -35.4], zoom: 6.2 });
      }
    }
  }, [communes, selected, fitKey, failed, mapReady]);

  if (failed) {
    return <>{fallback}</>;
  }

  return (
    <div
      ref={containerRef}
      role="group"
      aria-label="Mapa de compradores por comuna"
      className="absolute inset-0 h-full w-full"
    />
  );
}
