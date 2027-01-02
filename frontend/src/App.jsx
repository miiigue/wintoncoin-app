import React from 'react';
import OperationAuthorization from './components/OperationAuthorization.jsx';
import IncomingPayments from './components/IncomingPayments.jsx';
import PendingRatingModal from './components/PendingRatingModal.jsx';
import PendingTaskConfirmationModal from './components/PendingTaskConfirmationModal.jsx';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import MainLayout from './layouts/MainLayout';
import Home from './pages/Home.jsx';
import Login from './pages/Login.jsx';
import Register from './pages/Register.jsx';
import ForgotPassword from './pages/ForgotPassword.jsx';
import Wallet from './pages/Wallet.jsx';
import WalletRedDetail from './pages/WalletRedDetail.jsx';
import WalletBlueDetail from './pages/WalletBlueDetail.jsx';
import KycVerification from './pages/KycVerification.jsx';
import Exchange from './pages/Exchange.jsx';
import AdminGate from './components/AdminGate.jsx';
import AdminWeb3Panel from './pages/AdminWeb3Panel.jsx';
import AdminEconomicRules from './pages/AdminEconomicRules.jsx';
import ArchitectureFlows from './pages/ArchitectureFlows.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Recovery from './pages/Recovery.jsx';
import BlueIouGuide from './pages/BlueIouGuide.jsx';
import ComoFunciona from './pages/ComoFunciona.jsx';

/**
 * ============================================================================
 * [WINTONCOIN] - ENRUTADOR PRINCIPAL: App
 * ============================================================================
 * Define el mapa de navegación SPA de la plataforma con resiliencia total:
 * 
 * Estructura de Rutas:
 * - "/" & "/index.html" & "/index" -> MainLayout (Header + Landing + Footer + BackToTop)
 * - "/dashboard" & "/contract_interaction.html" -> Dashboard (Panel central React 2026)
 * - "/wallet" & "/wallet.html" -> Wallet (Billetera FinTech React 2026)
 * - "/exchange" & "/exchange.html" -> Exchange (Exchange Oficial FIFO 2026)
 * - "/flows" & "/admin/flows" -> ArchitectureFlows (Simulador Dinámico de Arquitectura)
 * - "/login" & "/login.html" -> Login (Vista de autenticación independiente)
 * - "/register" & "/register.html" -> Register (Wizard de registro independiente)
 * - "/forgot-password" & "/forgot-password.html" -> ForgotPassword (Recuperación)
 * - "*" (Comodín) -> Redirección segura a "/" para garantizar CERO pantallas en blanco.
 * ============================================================================
 */
const PUBLIC_NO_PAYMENT_BANNER_PATHS = new Set([
  '/', '/index', '/index.html',
  '/login', '/login.html',
  '/register', '/register.html',
  '/forgot-password', '/forgot-password.html'
]);

function GlobalIncomingPayments() {
  const { pathname } = useLocation();
  if (PUBLIC_NO_PAYMENT_BANNER_PATHS.has(pathname)) return null;
  return (
    <>
      <IncomingPayments />
      <PendingRatingModal />
      <PendingTaskConfirmationModal />
    </>
  );
}

function App() {
  return (
    <OperationAuthorization>
      <GlobalIncomingPayments />
      <Routes>
      {/* Vistas Corporativas / Landing con Layout Maestro (Header y Footer globales) */}
      <Route path="/" element={<MainLayout />}>
        <Route index element={<Home />} />
        <Route path="index.html" element={<Home />} />
        <Route path="index" element={<Home />} />
      </Route>

      {/* Dashboard Principal del Usuario (100% React SPA) */}
      <Route path="/dashboard" element={<Dashboard />} />
      <Route path="/contract_interaction.html" element={<Dashboard />} />

      {/* Aplicación Web3 FinTech (Billetera & Exchange) - Sin Footer de marketing innecesario */}
      <Route path="/wallet" element={<Wallet />} />
      <Route path="/wallet.html" element={<Wallet />} />
      <Route path="/wallet/red" element={<WalletRedDetail />} />
      <Route path="/wallet/red.html" element={<WalletRedDetail />} />
      <Route path="/wallet/blue" element={<WalletBlueDetail />} />
      <Route path="/wallet/blue.html" element={<WalletBlueDetail />} />
      <Route path="/kyc" element={<KycVerification />} />
      <Route path="/kyc.html" element={<KycVerification />} />
      <Route path="/exchange" element={<Exchange />} />
      <Route path="/exchange.html" element={<Exchange />} />
      <Route path="/recovery" element={<Recovery />} />
      <Route path="/recovery.html" element={<Recovery />} />
      <Route path="/blue-iou" element={<BlueIouGuide />} />
      <Route path="/blue-iou.html" element={<BlueIouGuide />} />
      <Route path="/como-funciona" element={<ComoFunciona />} />
      <Route path="/como-funciona.html" element={<ComoFunciona />} />

      {/* Simulador Dinámico de Arquitectura y Flujos de Procesos React */}
      <Route path="/flows" element={<ArchitectureFlows />} />
      <Route path="/architecture" element={<ArchitectureFlows />} />
      <Route path="/admin/flows" element={<AdminGate><ArchitectureFlows /></AdminGate>} />

      {/* Panel Administrativo Web3 y Gobernanza de Smart Contracts V4 */}
      <Route path="/admin/web3" element={<AdminGate><AdminWeb3Panel /></AdminGate>} />
      <Route path="/admin/contracts" element={<AdminGate><AdminWeb3Panel /></AdminGate>} />
      <Route path="/admin-contracts.html" element={<AdminGate><AdminWeb3Panel /></AdminGate>} />
      <Route path="/admin-web3.html" element={<AdminGate><AdminWeb3Panel /></AdminGate>} />
      <Route path="/admin/economic-rules" element={<AdminGate><AdminEconomicRules /></AdminGate>} />
      <Route path="/admin-economic-rules" element={<AdminGate><AdminEconomicRules /></AdminGate>} />
      <Route path="/admin-economic-rules.html" element={<AdminGate><AdminEconomicRules /></AdminGate>} />

      {/* Rutas de Autenticación Independientes (Sin Header/Footer) */}
      <Route path="/login" element={<Login />} />
      <Route path="/login.html" element={<Login />} />
      <Route path="/register" element={<Register />} />
      <Route path="/register.html" element={<Register />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />
      <Route path="/forgot-password.html" element={<ForgotPassword />} />

      {/* Fallback Universal: Si ninguna ruta coincide, redirige de forma segura al inicio */}
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes></OperationAuthorization>
  );
}

export default App;

