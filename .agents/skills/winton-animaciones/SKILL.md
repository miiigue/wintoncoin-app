---
name: winton-animaciones
description: Diseña diagramas visuales animados e interactivos en React (SVG/CSS puro) para explicar reglas económicas, arquitectura y flujos de WintonCoin usando los 3 formatos visuales aprobados (Carriles Comparativos, Arco de Flujo con Cambio de Estado y Cuadrícula de Tarjetas en Vivo).
---

# Skill: Formatos de Animaciones Explicativas de WintonCoin

Cuando el usuario pida explicar una regla económica, flujo de producto, custodia, arquitectura o comparativa con **diagramas animados**, elige **el formato que mejor encaje lógicamente** con la explicación (nunca fuerces un formato).

## Reglas Globales Obligatorias
1. **Stack ligero y seguro:** React + SVG/CSS puro (sin librerías pesadas externas, **cero `dangerouslySetInnerHTML`**).
2. **Estética base:** Fondo oscuro carbón/índigo (`#070b14` – `#0f172a`), tipografía `Outfit` (títulos/números) + `Inter` (cuerpo), bordes sutiles (`rgba(148,163,184,0.18)`), brillos suaves semánticos:
   - Azul (`#38bdf8` / `#2563eb`): token **BLUE**, protocolo, emisión.
   - Verde (`#34d399` / `#10b981`): **disponible / permitido / liberado / verificado**.
   - Ámbar (`#fbbf24` / `#f59e0b`): **en parking / custodia / advertencia / espera**.
   - Rojo (`#f87171` / `#ef4444`): **compromiso RED / bloqueado / mora / rechazo**.
3. **Accesibilidad y móvil:** Incluir siempre `@media (prefers-reduced-motion: reduce)` y diseño responsive (`<= 768px` apila o escala el SVG con `viewBox`).
4. **Terminología y rigor:** Usar siempre **compromiso RED** (nunca la palabra prohibida). Nunca inventar reglas económicas ni prometer paridad fiat fija. Comprobar que los importes sumen `TotalSupply(BLUE) == TotalSupply(RED)`.

---

## Formato 1: Carriles Comparativos en Paralelo
*Inspirado en comparativas de protocolos (gRPC vs GraphQL vs REST).*
- **Estructura:** 2 o 3 carriles verticales tintados con barra de acento lateral y borde redondeado. Arriba el nodo origen; abajo el destino (ej. billetera/tarjeta).
- **Animación:** Paquetes/puntos luminosos descienden por una línea guía vertical; al llegar encienden bloques internos y muestran contadores en píldoras (`1 RUTA`, `0%`, `✓`). Puede incluir barra vertical de porcentaje retenido/exceso.
- **Cuándo usarlo:** Comparar 2–3 caminos en paralelo (Venta vs Solicitud, Pago con BLUE vs Compromiso RED, escenarios de comisión).

## Formato 2: Arco de Flujo con Cambio de Estado y Titular Hero
*Inspirado en diagramas de transición de estado (What Is a VPN).*
- **Estructura:**
  - Barra lateral semántica de 4px que cambia de color según el estado activo.
  - Encabezado con título, subtítulo breve y **píldora/selector de estado** (`EN PARKING` vs `LIBERADO`, `AL DÍA` vs `MORA`, `SIN GARANTÍA` vs `CON GARANTÍA`).
  - Fila horizontal de nodos icónicos minimalistas conectados por **arcos SVG curvos**.
  - Debajo, un **titular gigante de impacto** (`clamp(1.7rem, 4vw, 2.8rem)`) en el color del estado, acompañado de 1 subtítulo y 1 frase de conclusión en negrita (ej. `ESTADO: RETENIDO → LIBERADO`).
- **Animación:** Partículas luminosas recorren los arcos SVG (`offset-path` o `stroke-dashoffset` / `animateMotion`) con etiquetas flotantes (`30 DÍAS`, `BLOQUEADO`, `QUEMA 1:1`, `USDT`). Al cambiar el selector de estado, cambian los colores, se abren/bloquean ramas y se actualiza el titular Hero.
- **Cuándo usarlo:** Cambios de estado, antes/después, custodia vs disponibilidad, permisos y bloqueos (ej. **Los Dos Estados del Token BLUE**, **Cobertura FIFO**, **Mora y Cura**).

## Formato 3: Cuadrícula de Tarjetas en Vivo
*Inspirado en mosaicos de algoritmos (6 Load Balancing Algorithms).*
- **Estructura:** Cuadrícula `2x2` o `2x3` de tarjetas numeradas (`1`, `2`, `3`, `4`...), cada una con título, mini-diagrama SVG en vivo (nodos `A/B/C` o anillo circular), fórmula/estado de 1 línea y pie explicativo breve.
- **Animación:** Múltiples partículas o pulsos discretos en bucle continuo, sincronizados pero de baja distracción.
- **Cuándo usarlo:** Paneles resumen que muestran 4 a 6 reglas o mecanismos simultáneamente (ej. vista general del Centro de Reglas Económicas).
