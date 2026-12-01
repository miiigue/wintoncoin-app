# Transición de estado V6 exclusivamente en Demo

Estado: procedimiento de evaluación y criterios de aceptación; **no hay un migrador de estado vivo implementado**. Fecha: 2026-11-24. Referencia de correcciones: `e1e498c`, preparado en `codex/economics-198-demo`.

Este documento no ejecuta operaciones ni autoriza firmas. No consultar Producción, `main`, credenciales ajenas a Demo ni redes distintas de la Demo autorizada. La nueva suite debe permanecer congelada hasta la autorización correspondiente de pruebas activas.

## 1. Qué puede actualizarse y qué no

`RiskRegistry` no es un proxy. Publicar un contrato nuevo no cambia las referencias que ya consultan los contratos existentes:

- `BlueTokenV6.riskRegistry`, `PaymentEngine.risk`, `ExchangeRouter.risk`, `CollateralVaultV6.risk` y `ExtensionManager.risk` son inmutables.
- `BlueTokenV6.supplyController` y `exchange`, `RedTokenV6.supplyController`, `CommitmentLedger.paymentEngine` y `PaymentAuthorization.paymentEngine` se enlazan una sola vez. Sus setters rechazan un segundo enlace.
- La sustitución de `RiskRegistry` alcanza por tanto tokens, engine, ledger/autorización y dependencias económicas del exchange/bóveda. No existe una actualización aislada del registro que preserve esas instancias.
- Otros módulos tienen configuraciones editables, pero eso no elimina las dependencias anteriores. La matriz final de reutilización debe verificarse contra getters y código de cada instancia; no asumir que una dirección puede mantenerse solo porque su ABI coincide.
- Las cuentas inteligentes de usuarios y la base SQL no deben recrearse por cambiar la suite. Sus autorizaciones, contratos de token aprobados y firmas pendientes sí requieren inventario y conciliación.

Evidencia: fuentes en `web3-contracts/contracts/v6/{tokens,core,exchange,vault}` y pruebas `test/v6/MigrationReadiness.test.js`.

## 2. Límite real de las herramientas actuales

`web3-contracts/scripts/deploy-v6-draft.cjs` despliega contratos nuevos, configura enlaces y comprueba al final modo `PRELAUNCH_FROZEN` y suministro BLUE/RED cero. Despliega además un `MockERC20` nuevo para USDT Demo. Su diario permite reanudar ese despliegue, **no restaurar la economía anterior**.

No hay en ese script un importador de:

- Saldos BLUE/RED por titular ni parking por lote/fecha.
- Lotes de compromisos con identificador, orden, vencimiento, comisión y margen.
- Garantías, consentimientos, reservas de exchange, órdenes FIFO o reembolsos.
- Nonces/firma consumida, autorizaciones de token, épocas Merkle y reclamos de tesorería.

Las funciones ordinarias no sustituyen a ese importador: `CommitmentLedger.createCommitment` rechaza vencimientos pasados; `BlueTokenV6.mintWithParking` exige liberación futura; `PairedSupplyController` no permite emitir ni quemar en modo congelado. Recrear pagos cambia estado, plazos, comisiones y derechos. Copiar perfiles no restaura activos.

## 3. Inventario reproducible, antes de decidir la transición

Preparar un exportador de solo lectura y ensayarlo localmente antes de consultar Demo. Debe rechazar otro `chainId` que `11155420`, comprobar el ancla y huella del manifiesto Demo, y no cargar ningún firmante. Nunca inferir el entorno por el nombre de una variable de conexión.

Cada exportación debe registrar `chainId`, direcciones, codehashes, bloque/hash canónico, finalidad y fecha. Paginar todos los registros. Si falta historial RPC, un bloque cambia o un total no cuadra, el inventario queda incompleto y la transición se detiene.

Descubrir titulares mediante eventos desde los bloques de despliegue y confrontar con SQL. No limitarse a usuarios activos en la base: exchange, tesorería, bóveda, cuentas no indexadas y beneficiarios históricos también pueden tener estado.

Inventario mínimo:

1. Por titular: KYC, límite, nivel; BLUE total/libre/parking; cada lote de parking, saldo y liberación; RED y cada lote activo del ledger; versión y próximo identificador.
2. Bóveda: saldo USDT físico, garantía por cuenta, parte libre/reservada, consentimiento automático y obligaciones vinculadas al exchange.
3. Exchange: órdenes por lado en orden real FIFO, remanentes, estado, colateralización, índices/cabezas; custodia física, reservas agregadas y reembolsos pendientes por cuenta.
4. Tesorería y configuración: balances, compromisos, épocas/reclamos de recompensas, propuestas pendientes, timelocks, parámetros, owners, operadores y guardianes.
5. SQL: usuarios/billeteras, política y excepciones, episodios de mora, trabajos pendientes, reservas de publicaciones, aceptaciones/pagos, cursores del indexador y operaciones firmadas. Antes de leer columnas de migración 128, comprobar su existencia.
6. Firmas: operaciones `prepared`, `pending`, `conflict` y sus recibos/nonces, destinos, cadenas, plazos y huellas. Un estado SQL abandonado no invalida una firma válida en blockchain. No eliminar bytes ni registros para aparentar conciliación.

Comprobaciones a bloque fijo: suministro BLUE = suministro RED = suma de balances respectivos; RED por cuenta = outstanding del ledger; parking <= BLUE; sumas de reservas/reembolsos = totales de custodia; solvencia física; reservas de bóveda no contadas dos veces. Exportación SQL y on-chain necesitan una ventana conciliada: no afirmar atomicidad entre ambos sistemas sin contención de escrituras.

## 4. Dos rutas distintas

### Ruta A: suite sin obligaciones económicas vivas

Es viable con herramientas actuales solamente si el inventario demuestra suministro BLUE/RED cero, todos los lotes activos con saldo cero, ausencia de órdenes abiertas y reembolsos, garantías/reservas cero y ninguna operación pendiente que pueda reintroducir actividad en la suite anterior.

También conciliar activos USDT ficticios de usuarios y contratos, bonos reclamables, reservas SQL y propuestas administrativas. Suministro cero por sí solo es insuficiente. Si se cambia de MockUSDT, no presentar el saldo del token nuevo como si fuera el anterior: la continuidad de ese activo necesita una decisión y mecanismo propios. Retener las direcciones e historial anteriores para consulta por época.

Con esas condiciones verificadas:

1. Preparar suite destino congelada mediante el script existente, con plan/diario/presupuesto y red Demo verificables.
2. Reproducir perfiles/configuraciones autorizadas, conservar usuarios/billeteras e historial SQL, aplicar migraciones y verificar permisos y setters independientes.
3. Conciliar pendientes y detener escritores/operadores de la suite anterior según sus permisos efectivos. La pausa de modo no bloquea todos los setters administrativos. Verificar que ningún proceso siga emitiendo planes hacia la huella antigua.
4. Publicar manifiesto y versión de aplicación compatibles como una sola entrega coordinada; reconstruir índices desde los bloques correctos y verificar readiness. No marcar listo un índice vacío mientras falta historial.
5. Verificar modo congelado, límites/perfiles, invariantes, lectura de historial por época y ausencia de operaciones cruzadas. La habilitación económica exige la autorización del usuario.

No ejecutar un vaciado para cumplir artificialmente esta ruta: liquidar compromisos, cancelar órdenes o retirar garantías altera el escenario de pruebas y requiere evaluación y autorización específica del usuario.

### Ruta B: suite con estado vivo que debe preservarse exactamente

**Bloqueada con el código actual.** No cambiar manifiesto, no publicar escritores incompatibles y no duplicar saldos en la suite nueva. Un snapshot es evidencia, no restauración.

Se necesita diseñar y probar un mecanismo de transición que preserve titulares, cantidades, parking, vencimientos originales, prioridad FIFO, márgenes, reservas y reembolsos. La autoridad de importación debe estar acotada a una raíz/época verificable, proteger contra repetición, cerrarse definitivamente y no abrir emisión unilateral ni transferencias BLUE arbitrarias.

La preservación 1:1 debe ser cierta en cada transacción. Además, no se puede contar el mismo activo como gastable en ambas suites: la transición debe invalidar el derecho económico antiguo antes o atómicamente con el nuevo, con trazabilidad de qué unidades se consumieron. Congelar la suite antigua conserva sus saldos; no equivale a quemarlos ni a resolver por sí solo la duplicación. Un migrador que hace primero mint en destino y luego burn en origen, o usa un bloqueo reversible como sustituto sin análisis, no satisface este criterio.

Las restricciones actuales del origen pueden hacer inviable una migración exacta sin nuevas decisiones de arquitectura. Antes de programar accesos privilegiados, demostrar la ruta completa en una réplica local con estado representativo. Si no es posible, mantener la suite anterior y presentar opciones concretas al usuario; no reiniciar cuentas ni datos silenciosamente.

## 5. Ensayos y criterios de aceptación

Pruebas locales existentes en `MigrationReadiness.test.js` comprueban que un registro nuevo no cambia las referencias anteriores, que los tokens no admiten sustituir su controlador, que el ledger no se puede reenlazar ni reconstruir con vencimiento pasado, que no puede reconstruirse un parking ya liberado con la función ordinaria de emisión, y que congelar bloquea mint/burn pero no todos los setters de perfil. Comprueban además la conservación de saldos y paridad cuando esos intentos fallan. Estas pruebas demuestran límites, no una migración exitosa.

Antes de aprobar una Ruta B deben añadirse ensayos con: parking parcial y vencido; titular distinto de BLUE y RED; compromisos vencidos y prorrogados; varios lotes con igual vencimiento; órdenes parcialmente ejecutadas; garantías reservadas/reembolsos; BLUE en tesorería; firmas antiguas válidas y operaciones con respuesta perdida; corte/reinicio de cada paso; repetición del importador y reorganización del bloque de anclaje. Comparar datos completos y totales antes/después, no solo suministro agregado.

Un despliegue completo debe aportar hashes de commit/bytecode/manifiesto, recibos, resultados de conciliación y pruebas HTTP/UI. No sustituir esa evidencia por resultados unitarios ni por la existencia de documentación.

## 6. Recuperación y separación de épocas

Conservar exportaciones, huellas, recibos e historial de cada suite. Nunca sobrescribir la dirección de una operación histórica con la del nuevo contrato.

Si el destino no ha recibido estado ni operaciones, puede mantenerse congelado mientras se corrige la entrega. Una vez que se haya transferido o reconstruido estado, volver al manifiesto anterior no es un rollback suficiente: requiere conciliación inversa demostrada y ausencia de doble gasto. Ante incertidumbre, detener escrituras y conservar ambas evidencias para recuperación.
