require('dotenv').config();
const express = require('express');
const cors = require('cors');
const MetaApi = require('metaapi.cloud-sdk').default;

const app = express();
app.use(cors());
app.use(express.json());

// ── CONFIGURACIÓN ──────────────────────────────────────
const TOKEN      = process.env.META_API_TOKEN;    // Tu token de MetaApi
const ACCOUNT_ID = process.env.META_ACCOUNT_ID;   // Tu Account ID de MetaApi
const LIMITE_PCT = parseFloat(process.env.LIMITE_PORCENTAJE || '1'); // % pérdida máxima
const BLOQUEO_HORAS = parseFloat(process.env.BLOQUEO_HORAS || '5'); // horas de bloqueo

// ── ESTADO EN MEMORIA ──────────────────────────────────
let estado = {
  conectado: false,
  bloqueado: false,
  bloqueoHasta: null,
  balance: 0,
  equity: 0,
  pnlHoy: 0,
  limiteUSD: 0,
  pctUsado: 0,
  ultimaActualizacion: null,
  error: null,
};

let connection = null;
let account    = null;

// ── CONECTAR A METAAPI ─────────────────────────────────
async function conectar() {
  try {
    console.log('🔌 Conectando a MetaApi...');
    const api = new MetaApi(TOKEN);
    account = await api.metatraderAccountApi.getAccount(ACCOUNT_ID);

    if (!['DEPLOYING', 'DEPLOYED'].includes(account.state)) {
      await account.deploy();
    }
    await account.waitConnected();

    connection = account.getStreamingConnection();
    await connection.connect();
    await connection.waitSynchronized();

    estado.conectado = true;
    estado.error = null;
    console.log('✅ Conectado a MT5 correctamente');

    // Iniciar monitoreo cada 10 segundos
    setInterval(monitorear, 10000);
    monitorear(); // primera vez inmediata

  } catch (err) {
    estado.error = err.message;
    estado.conectado = false;
    console.error('❌ Error al conectar:', err.message);
    // Reintentar en 30 segundos
    setTimeout(conectar, 30000);
  }
}

// ── MONITOREO PRINCIPAL ────────────────────────────────
async function monitorear() {
  if (!connection) return;

  try {
    const info    = connection.terminalState;
    const account = info.accountInformation;
    if (!account) return;

    const balance = account.balance;
    const equity  = account.equity;
    const limUSD  = balance * (LIMITE_PCT / 100);
    const pnlHoy  = equity - balance; // negativo si perdiste
    const pctUsado = Math.abs(Math.min(pnlHoy, 0)) / limUSD * 100;

    estado.balance  = balance;
    estado.equity   = equity;
    estado.pnlHoy   = pnlHoy;
    estado.limiteUSD = limUSD;
    estado.pctUsado  = Math.min(pctUsado, 100);
    estado.ultimaActualizacion = new Date().toISOString();

    console.log(`📊 Balance: $${balance} | Equity: $${equity} | P&L: $${pnlHoy.toFixed(2)} | Riesgo: ${pctUsado.toFixed(1)}%`);

    // ── ACTIVAR BLOQUEO ──────────────────────────────
    if (pctUsado >= 100 && !estado.bloqueado) {
      console.log('🔴 LÍMITE ALCANZADO — Cerrando posiciones y bloqueando...');
      await cerrarTodasLasPosiciones();
      activarBloqueo();
    }

    // ── DESACTIVAR BLOQUEO si ya pasaron las horas ──
    if (estado.bloqueado && estado.bloqueoHasta && new Date() > new Date(estado.bloqueoHasta)) {
      estado.bloqueado  = false;
      estado.bloqueoHasta = null;
      console.log('✅ Bloqueo levantado — nueva sesión disponible');
    }

  } catch (err) {
    console.error('⚠️ Error en monitoreo:', err.message);
  }
}

// ── CERRAR TODAS LAS POSICIONES ────────────────────────
async function cerrarTodasLasPosiciones() {
  try {
    const positions = connection.terminalState.positions;
    if (!positions || positions.length === 0) {
      console.log('ℹ️ Sin posiciones abiertas');
      return;
    }
    for (const pos of positions) {
      await connection.closePosition(pos.id, {});
      console.log(`🔒 Posición cerrada: ${pos.symbol} ${pos.type}`);
    }
    console.log(`✅ ${positions.length} posición(es) cerrada(s)`);
  } catch (err) {
    console.error('❌ Error cerrando posiciones:', err.message);
  }
}

// ── ACTIVAR BLOQUEO ────────────────────────────────────
function activarBloqueo() {
  const hasta = new Date(Date.now() + BLOQUEO_HORAS * 3600 * 1000);
  estado.bloqueado    = true;
  estado.bloqueoHasta = hasta.toISOString();
  console.log(`🔒 Cuenta bloqueada hasta: ${hasta.toLocaleString()}`);
}

// ══════════════════════════════════════════════════════
//  API ENDPOINTS — el dashboard los llama
// ══════════════════════════════════════════════════════

// Estado completo
app.get('/estado', (req, res) => {
  res.json(estado);
});

// Health check para Railway
app.get('/', (req, res) => {
  res.json({ ok: true, mensaje: 'PEQSR Server activo 🛡️', estado: estado.conectado ? 'conectado' : 'desconectado' });
});

// Forzar bloqueo manual (desde el dashboard)
app.post('/bloquear', (req, res) => {
  activarBloqueo();
  res.json({ ok: true, bloqueoHasta: estado.bloqueoHasta });
});

// Resetear bloqueo (solo para testing)
app.post('/resetear', (req, res) => {
  estado.bloqueado    = false;
  estado.bloqueoHasta = null;
  res.json({ ok: true });
});

// ── INICIAR ────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Servidor PEQSR corriendo en puerto ${PORT}`);
  if (TOKEN && ACCOUNT_ID) {
    conectar();
  } else {
    console.warn('⚠️ Faltan META_API_TOKEN o META_ACCOUNT_ID en las variables de entorno');
  }
});
