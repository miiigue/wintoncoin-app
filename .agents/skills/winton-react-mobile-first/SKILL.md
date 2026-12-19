---
name: winton-react-mobile-first
description: Estándar obligatorio de diseño responsive mobile-first en React y CSS moderno seguro para WintonCoin. Garantiza cero recortes horizontales, SVGs fluidos, touch targets >= 44px, carga segura sin auto-abort en hooks y compatibilidad total en todos los teléfonos.
---

# Skill: Estándar React Mobile-First Seguro (WintonCoin)

Aplica esta skill **siempre** que diseñes, migres o corrijas una vista o componente React destinado a usuarios en teléfonos móviles, tablets o escritorio.

---

## 1. Cero Desborde Horizontal (Layout & Grid Hygiene)
1. **Nunca uses `width: 100vw`** en contenedores de página (incluye la barra de scroll y rompe el ancho en móviles); usa siempre `width: 100%; max-width: 100%; overflow-x: clip; box-sizing: border-box;`.
2. **Regla `min-width: 0` en Grid y Flex:**
   - En CSS Grid móvil usa `grid-template-columns: minmax(0, 1fr);` (nunca solo `1fr`, porque `1fr` equivale a `minmax(auto, 1fr)` y un hijo ancho empuja toda la tarjeta fuera de la pantalla).
   - Todo contenedor hijo directo de un Grid o Flex que contenga texto, botones o SVGs debe llevar `min-width: 0; max-width: 100%;`.
3. **Tipografía fluida sin recortes ni sílabas rotas:**
   - Usa `clamp()` en títulos y cifras hero (`font-size: clamp(1.35rem, 4.8vw, 2.5rem)`).
   - Usa `overflow-wrap: break-word;` en párrafos/títulos, y evita `overflow-wrap: anywhere` en etiquetas cortas, botones o steppers para no partir palabras en sílabas.

---

## 2. Diagramas SVG y Componentes Visuales Fluidos en Móvil
1. **Escalado proporcional con `viewBox`:**
   - En pantallas `<= 768px`, **prohibido** fijar `min-width: 580px` o anchos fijos en píxeles sobre `<svg>`.
   - Aplica `width: 100%; min-width: 0; max-width: 100%; height: auto; display: block;` para que el SVG escale nítidamente al ancho exacto del teléfono.
2. **Cabeceras de tarjetas en móvil:**
   - En `<= 640px`, apila título + selector (`flex-direction: column; align-items: stretch;`) y haz que los controles de pestañas/modos envuelvan (`flex-wrap: wrap`) o ocupen ancho completo sin salirse del borde.
3. **Colisión con ribbon `DEMO MODE`:**
   - Reserva margen superior/derecho o ajusta la barra superior en móvil (`padding-right` o disposición vertical limpia) para que ningún botón o píldora informativa quede oculto debajo del ribbon diagonal `DEMO MODE`.

---

## 3. Interacción Táctil, Viewport Moderno y Accesibilidad
1. **Touch targets:** Todo botón, pestaña o enlace interactivo debe tener `min-height: 44px; touch-action: manipulation;`.
2. **Viewport móvil moderno:** En modales y overlays usa `100dvh` y `padding: max(1rem, env(safe-area-inset-bottom))` para respetar barras de navegación y notch de iOS/Android.
3. **Accesibilidad:** Roles ARIA completos en pestañas (`tablist`, `tab`, `tabpanel`, `aria-selected`) y modales (`role="dialog"`, `aria-modal="true"`, cierre con `Escape` y clic en overlay), además de `:focus-visible` visible y `@media (prefers-reduced-motion: reduce)`.

---

## 4. Seguridad y Patrones React Modernos (Anti-Bugs / Zero-Trust)
1. **Hooks `useEffect` sin auto-abort accidental:**
   - **Nunca** pongas un estado que cambia dentro del mismo efecto (como `status === 'loading'`) en el array de dependencias si el `cleanup` ejecuta `controller.abort()`. Al pasar de `'idle'` a `'loading'`, React ejecuta el cleanup y cancela el propio `fetch`.
   - Usa un contador explícito de intento (`fetchAttempt` / `reloadKey`) o un estado de carga separado que no re-dispare el cleanup mientras la petición está en curso.
2. **Zero-Trust en contenido externo (YouTube / CMS / APIs):**
   - Prohibido `innerHTML` y `dangerouslySetInnerHTML`.
   - Valida todo ID externo con allowlist estricta (ej. `/^[a-zA-Z0-9_-]{6,20}$/` para YouTube) antes de construir URLs de miniaturas o `<iframe>`.
   - Todo enlace externo con `target="_blank"` debe incluir `rel="noopener noreferrer"`.
3. **Terminología canónica:** En texto visible para usuarios, usar siempre **compromiso RED** (nunca la palabra prohibida) y lenguaje claro sin tecnicismos ni nombres internos.
