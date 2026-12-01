# Catálogo Maestro de Funcionalidades — WintonCoin (`FEATURES.md`)

> **Catálogo de código y objetivos de producto; no acredita despliegue ni certificación**
> **Arquitectura:** Modular V6 On-Chain (Optimism / OP Stack) + Backend Node.js/PostgreSQL + Frontend React SPA / PWA
> **Criterios técnicos:** permisos mínimos, trazabilidad y lectura on-chain. No se aporta evidencia de certificación ISO 27001 ni informe SOC 2 Type II.
> **Última Actualización:** 2026-11-24

---

## Estado y alcance de esta edición

Este catálogo describe fuentes del repositorio y trabajo preparado en `codex/economics-198-demo`. La presencia de una ruta o contrato no demuestra que esté desplegado, habilitado o validado de extremo a extremo. No se ha comprobado el despliegue público para esta edición. Producción y `main` quedan fuera del alcance y no se han consultado.

- **Base de código:** `1f33f4c`; el cambio de encolado KYC de `b9c0326` se ha incorporado al árbol de trabajo para revisión conjunta.
- **Preparado, pendiente de integración contractual:** `e1e498c`, que agrega cambios independientes de perfil, persistencia del episodio de mora y cálculo de cobertura/comisión alineado con V6. Estos cambios necesitan una suite compatible; no deben presentarse como disponibles en la suite Demo anterior.
- **En desarrollo:** entrega durable de notificaciones y tratamiento de bonos nuevos durante mora. Sus estados finales deben acompañarse de commit y pruebas antes de declararlos publicados.
- **Migración de estado pendiente:** el despliegue existente crea una suite vacía. No implementa importación de saldos, lotes, parking ni órdenes. Véase [procedimiento de transición Demo](V6_DEMO_STATE_TRANSITION.md).

Las secciones siguientes son un inventario funcional del código. Las reglas económicas son requisitos; las pruebas y la evidencia de despliegue deben registrarse por separado.

---

## 1. Principios e Invariantes Económicas (Reglas de Oro)

Las siguientes reglas económicas deben mantenerse en cada implementación y comprobarse mediante pruebas. Su descripción no constituye una conclusión de cumplimiento legal:

1. **Paridad Monetaria Inmutable 1:1 (`BLUE == RED`):**
   - `TotalSupply(BlueTokenV6) === TotalSupply(RedTokenV6)` verificada antes y después de cada emisión o quema pareada en `PairedSupplyController.sol`.
   - Ningún usuario ni la plataforma pueden emitir BLUE sin generar simultáneamente el **compromiso RED** equivalente.
2. **Prohibición de Transferencias P2P Directas de BLUE:**
   - `BlueTokenV6` prohíbe transferencias directas entre billeteras fuera del protocolo. Todo flujo económico pasa por `PaymentEngine` o `ExchangeRouter`.
3. **Regla de Parking (BLUE en Parking vs. BLUE Libre):**
   - Los tokens BLUE recibidos en pagos nacen en **parking** durante su periodo de maduración.
   - El BLUE en parking **puede utilizarse para amortizar compromisos RED** (quema pareada 1:1), pero **no puede venderse en el Exchange FIFO** hasta que termine su plazo de parking.
4. **Compromisos RED (Sin uso de la palabra deuda):**
   - Toda obligación de restitución se registra como lotes acotados de **compromiso RED** en `CommitmentLedger.sol` con fecha de vencimiento configurable (`ProtocolConfig`, ej. 30 días).
   - **Mora y Halving:** Si un compromiso RED vence impago, el límite efectivo del usuario sufre una reducción del 50% por ciclo de 30 días de mora, con recuperación gradual del 10% mensual al liquidar la mora.
   - **Bloqueo por Vencimiento:** Mientras existan compromisos vencidos no cubiertos por BLUE (`matured > blue`), `PaymentEngine` bloquea originar nuevos compromisos RED.
5. **Incentivos de Tesorería por Dogfooding Protocolar:**
   - La Tesorería (`ProtocolTreasuryV6`) jamás transfiere BLUE por fuera del protocolo; todo bono o incentivo opera bajo el mismo flujo estándar vía `PaymentEngine` asumiendo compromiso RED y amortizándolo con sus comisiones BLUE acumuladas (variación neta cero en masa monetaria).
6. **Aislamiento Estricto de Entornos:**
   - El alcance autorizado es Demo (`demo.wintoncoin.com` / Optimism Sepolia `chainId 11155420`). La separación de bases de datos, contratos, credenciales y manifiestos es un requisito de aislamiento. Este documento no acredita una revisión de Producción; cualquier interacción con ella está prohibida en este trabajo.

---

## 2. Arquitectura Blockchain Modular V6 (`web3-contracts/contracts/v6/`)

| Módulo / Contrato | Función Principal |
| :--- | :--- |
| **`BlueTokenV6.sol`** | Token de crédito circulante (6 decimales) con saldo líquido, saldo en **parking** (`lockedBalanceOf`) y prohibición de transferencias P2P directas. |
| **`RedTokenV6.sol`** | Token intransferible (6 decimales) que representa el **compromiso RED** pendiente del usuario. |
| **`PairedSupplyController.sol`** | Autoridad única de emisión/quema pareada que exige la invariante `TotalSupply(BLUE) == TotalSupply(RED)` en cada operación. |
| **`RiskRegistry.sol`** | Registro on-chain de decisiones de KYC y riesgo: estado KYC (`isKYCVerified`), límite RED (`creditLimit`) y nivel (`level`, 0–6). Las actualizaciones independientes por campo (`setCreditLimit`, `setKycStatus`, `setLevel`) están preparadas en `e1e498c`, pendientes de integración contractual compatible. |
| **`CommitmentLedger.sol`** | Libro mayor de lotes de compromiso RED por usuario (`outstanding`, `matured`, `firstLotId`, `lot`). |
| **`PaymentEngine.sol` & `PaymentAuthorization.sol`** | Motor de pagos autorizados criptográficamente (EIP-712), pagos mixtos (BLUE + nuevo compromiso RED), amortización 1:1 con BLUE y liquidación de vencidos (`settleMatured`). |
| **`CollateralVaultV6.sol`** | Bóveda de garantías USDT: depósito, retiro de garantía libre (`freeCollateral`), respaldo de órdenes de intercambio (`exchangeReserved`), y protección automática de vencidos (`protectOverdue`). |
| **`ExchangeRouter.sol`, `FifoOrderBook.sol`, `ExchangeCustody.sol`, `ExchangeConfig.sol`** | Exchange descentralizado con cola estricta **FIFO** (primero en entrar, primero en salir) para intercambio BLUE/USDT 1:1 bruto menos comisión, custodia aislada de fondos, verificación de solvencia (`solvent`) y reembolsos pendientes (`pendingRefund`). |
| **`ProtocolModeController.sol`** | Modo compartido: `0 = NORMAL`, `1 = PRELAUNCH_FROZEN` (bloquea operaciones económicas protegidas), `2 = EMERGENCY_EXIT_ONLY` (salidas permitidas según cada contrato). No congela todos los setters administrativos, ni impide por sí mismo transferencias de USDT externas a estos contratos. |
| **`ProtocolConfig.sol`, `ExtensionManager.sol`, `ProtocolTreasuryV6.sol`** | Parámetros globales con timelock (`maxPayment`, `commitmentDuration`, `commissionBps`), prórrogas de vencimiento y tesorería institucional. |

---

## 3. Identidad, Autocustodia y Seguridad de Cuentas

| Funcionalidad | Descripción | Rutas / Componentes |
| :--- | :--- | :--- |
| **Registro y Autenticación** | Alta de usuarios con validación de país, verificación de correo, códigos de referido, JWT y recuperación de contraseña. | `Login.jsx`, `Register.jsx`, `ForgotPassword.jsx`, `authRoutes.js` |
| **Billetera Inteligente de Autocustodia (Safe 1.4.1 + Passkeys)** | Despliegue patrocinado de cuenta inteligente **Safe 1.4.1** por usuario mediante **WebAuthn / Passkey** P-256. La verificación local depende del autenticador (por ejemplo, biometría o PIN); una passkey no acredita por sí sola identidad legal. El diseño evita custodiar la clave privada de usuario en el servidor. | `Wallet.jsx`, `AccountSecurity.jsx`, `recoverableAccountRoutes.js` |
| **Respaldo y Recuperación Personal (12 Palabras + Timelock)** | Frase de respaldo de 12 palabras generada en el dispositivo, módulo de recuperación con espera obligatoria on-chain (`>= 24h`) y cancelación de emergencia ante recuperaciones no reconocidas. | `Recovery.jsx`, `PersonalRecovery.jsx`, `recoverableAccountRoutes.js` |
| **Protección de Menores y Tutores** | Gestión de cuentas tuteladas donde el tutor asume la responsabilidad financiera de los compromisos RED y reservas de escrow bajo bloqueo transaccional `FOR UPDATE`. | `minorRoutes.js`, `publicationController.js` |
| **Verificación KYC (Off-Chain + On-Chain)** | Revisión documental fuera de la cadena y decisión KYC publicada en `RiskRegistry`. No se publican allí los documentos; la dirección y su estado son públicos y pueden resultar vinculables a una persona. La proyección SQL de una operación confirmada es transaccional, pero SQL y blockchain no forman una sola transacción. | `accountIdentityAdminRoutes.js`, `adminRoutes.js` |

---

## 4. Billetera, Scoring Crediticio y Operaciones Financieras

| Funcionalidad | Descripción | Rutas / Componentes |
| :--- | :--- | :--- |
| **Panel de Billetera On-Chain en Vivo** | Lectura atómica anclada a bloque canónico de saldos BLUE (total, libre y en parking), compromiso RED, capacidad disponible, garantía USDT (total, libre, reservada) y lotes con vencimiento. | `Wallet.jsx`, `web3Routes.js`, `userRoutes.js` |
| **Amortización 1:1 con BLUE** | Quema simétrica de BLUE (incluido BLUE en parking) y compromiso RED firmada desde el dispositivo del usuario. | `Wallet.jsx`, `walletOperationRoutes.js` |
| **Gestión de Garantía USDT** | Depósito de USDT en `CollateralVaultV6`, retiro de garantía libre, transferencia externa de USDT y consentimiento explícito de garantía automática al vencimiento. | `Wallet.jsx`, `walletOperationRoutes.js` |
| **Motor de Scoring RED (Winton Trust Score)** | Cálculo del límite RED según política base, referidos KYC, actividad y recuperación. La persistencia idempotente por episodio está preparada en `e1e498c`; los bonos nuevos durante mora requieren su implementación y pruebas específicas. No se acredita aquí que esos cambios estén desplegados. | `creditScoringService.js`, `creditPolicyJobs.js` |
| **Patrocinio de Gas y Relayer Durable** | Patrocinio de gas con presupuestos diarios en PostgreSQL, candados `pg_advisory_lock` por firmante, idempotencia de bytes firmados y auto-recuperación de cuarentenas temporales. | `chainOperationStore.js`, `safeExecution.js`, `gasSponsorship.js` |
| **Estado de Cuenta y Consulta Personal** | Historial de operaciones, amortizaciones y compromisos RED. Es un estado de cuenta de la aplicación, no un extracto emitido por una entidad bancaria. | `Dashboard.jsx`, `estado-cuenta.html`, `transactionRoutes.js` |

---

## 5. Exchange FIFO y Mercado P2P

| Funcionalidad | Descripción | Rutas / Componentes |
| :--- | :--- | :--- |
| **Exchange FIFO BLUE / USDT** | Creación de órdenes de venta de BLUE libre y compra de BLUE con USDT en cola FIFO estricta, cancelación, reactivación y reclamo de devoluciones pendientes. | `Exchange.jsx`, `walletOperationRoutes.js` |
| **Indexador Canónico V6 del Exchange** | Worker en segundo plano que sincroniza `ExchangeRouter`, `FifoOrderBook` y `ExchangeCustody`, soporta recuperación paginada ante estado histórico podado (`code 4444`) y concilia `totalReserved`, `totalPendingRefund` y `solvent` al wei exacto antes de marcar `ready`. | `exchangeIndexerV6Worker.js`, `web3Routes.js` (`/exchange-queue`, `/exchange/:wallet`) |
| **Mercado P2P Fiat / Cripto** | Libro de ofertas P2P con ventanas de pago, límites de reputación, extensión controlada e historial de intercambios. | `p2p.html`, `p2p-history.html`, `p2pRoutes.js` |

---

## 6. Marketplace de Publicaciones, Referidos, Impulsores y Causas Solidarias

| Funcionalidad | Descripción | Rutas / Componentes |
| :--- | :--- | :--- |
| **Publicaciones (Solicitud, Venta, Venta Rápida, Donación)** | Gestión de publicaciones con cupos, repeticiones y evidencia. En modo normal Web3, las solicitudes validan cobertura y registran reservas contables de capacidad en PostgreSQL (`web3_escrow_holds`) por responsable/tutor. Crear esa fila no bloquea tokens en blockchain; el pago posterior debe validar nuevamente las condiciones contractuales. | `Dashboard.jsx`, `publish.html`, `publication-detail.html`, `publicationRoutes.js` |
| **Modo Pre-Lanzamiento e Impulsores (Boosters)** | Fase controlada previa a la apertura económica donde las tareas otorgan recompensas BLUE IOU multiplicadas por etapa sin generar compromisos RED circulantes. | `booster-profile.html`, `systemRoutes.js`, `prelaunchExitReadiness.js` |
| **Programa de Referidos** | Códigos únicos de invitación, tramos configurables con techo financiero y bonificación automática de límite RED al confirmarse el KYC del referido. | `referrals.html`, `userRoutes.js`, `referralRewardService.js` |
| **SOS Solidario y Ayuda Humanitaria** | Postulación de causas solidarias, verificación de beneficiarios, campañas de donación y coordinación de voluntarios. | `humanitarianRoutes.js`, `humanitarianUserRoutes.js`, `solidarioRoutes.js`, `volunteerRoutes.js` |
| **Winton Momentum y Academia** | Programa de aceleración de liquidez/participación y contenidos educativos interactivos. | `momentumRoutes.js`, `academyRoutes.js` |
| **Lista de Obligaciones Vencidas (LOVE)** | Registro transparente de compromisos RED vencidos penalizados. | `love.html`, `systemRoutes.js` |

---

## 7. Administración y Controles de Gobernanza

| Funcionalidad | Descripción | Rutas / Componentes |
| :--- | :--- | :--- |
| **Consola Web3 V6 (React)** | Diagnóstico de red y contratos, control atómico de modos de emergencia (`NORMAL`, `PRELAUNCH_FROZEN`, `EMERGENCY_EXIT_ONLY`), gestión de perfiles `RiskRegistry` (KYC, límite, nivel), parámetros globales y seguimiento de políticas RED. | `AdminWeb3Panel.jsx`, `V6EmergencyControl.jsx`, `V6ModeActivation.jsx`, `adminRoutes.js` |
| **Panel Administrativo General** | Gestión de usuarios, KYC, configuraciones en tiempo real, publicaciones, plantillas de correo, reclutamiento de impulsores y estadísticas de auditoría. | `admin-panel.html`, `adminRoutes.js`, `emailTemplateRoutes.js`, `recruitmentRoutes.js` |
| **Gobernanza y Registro de Auditoría** | Controles de guardianes (`governance_guardians`) y eventos en `audit_log`. La tabla es un registro SQL con eliminación programada tras 48 meses; no es inmutable. `auditService.js` registra errores de escritura sin propagarlos, por lo que no garantiza por sí solo que toda acción quede registrada. | `governance-panel.html`, `governanceRoutes.js`, `auditService.js` |
| **Notificaciones Push e In-App** | Notificaciones Web Push (VAPID) y centro de notificaciones internas para eventos transaccionales y sociales. | `notificationRoutes.js`, `inAppNotificationRoutes.js` |
| **Mapa Interactivo de Arquitectura** | Visualizador dinámico de flujos y arquitectura del protocolo. | `ArchitectureFlows.jsx` |
