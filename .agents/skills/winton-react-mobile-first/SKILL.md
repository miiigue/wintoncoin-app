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
1. **Escalado proporcional con `viewBox` vs. Legibilidad Real (Regla Obligatoria):**
   - En pantallas `<= 768px`, **prohibido** fijar `min-width: 580px` o anchos fijos en píxeles sobre `<svg>`.
   - Aplica `width: 100%; min-width: 0; max-width: 100%; height: auto; display: block;` para que el SVG nunca desborde el contenedor.
   - **Prohibido texto microscópico en celular:** si un SVG horizontal tiene `viewBox` ancho (`>= 600px`) y texto interno `<= 12px`, al encogerse a `~300px` en un teléfono de `360px` la letra cae a `3.5px–4.5px` (ilegible). En ese caso, en `<= 640px` **oculta el SVG horizontal** y renderiza un **flujo vertical nativo en HTML/CSS** (tarjetas apiladas de arriba hacia abajo con conectores/puntos animados y letra nítida de `14px–16px`).
2. **Cabeceras de tarjetas y selectores en móvil:**
   - En `<= 640px`, apila título + selector (`flex-direction: column; align-items: stretch;`).
   - Usa CSS Grid simétrico (`grid-template-columns: repeat(auto-fit, minmax(92px, 1fr))` o `repeat(3, minmax(0, 1fr))`) y etiquetas cortas para que las pestañas y botones segmentados quepan en **1 sola fila ordenada** sin botones huérfanos colgados abajo.
3. **Colisión con ribbon `DEMO MODE`:**
   - En pantallas `<= 768px`, reserva `padding-right` suficiente (`>= 5rem`) u oculta píldoras informativas secundarias a la derecha de la barra superior para que el listón diagonal `DEMO MODE` nunca tape texto ni botones.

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

---

## 5. Legibilidad Universal y Lenguaje Cotidiano (Edades 12 a 70 años)
1. **Tamaño y contraste aptos para vista cansada:**
   - Párrafos principales en móvil `>= 0.94rem–1rem` (`15px–16px`) con `line-height: 1.55–1.6` y contraste alto (`#e2e8f0` / `#f8fafc` sobre fondos oscuros; evita `#94a3b8` en texto explicativo largo).
   - Evita párrafos largos en `TODO MAYÚSCULAS` y letras menores a `12.5px` (`0.78rem`).
2. **Claridad desde los primeros 15 segundos:**
   - Explica conceptos propios (ej. **BLUE** y **compromiso RED**) en 1–2 frases simples antes de mostrar reglas, porcentajes o flujos.
   - Prefiere palabras cotidianas (*Plataforma*, *Fondo de protección*, *Confirmar entrega*, *Pausa temporal*, *clave secreta de recuperación*) sobre jerga bancaria o cripto (*tesorería, íntegros, neto, bóveda, penalización, tokens*).
   - En flujos de atraso o guías interactivas, comunica primero la tranquilidad al usuario (ej. *"Nunca pierdes tu cuenta ni tu saldo"*, *"Solo muestra ayuda en pantalla, no realiza pagos"*).
