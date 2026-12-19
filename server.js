'use strict';

// ============================================================================
// ARENA LIVE PRO V4: HYPER EDITION
// Servidor Node.js + Express + Socket.io + TikTok LIVE Connector (CommonJS)
// Listo para GitHub y Render.com - 5 Juegos, IA Anfitriona NLP, Hype Meter x3
// ============================================================================

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const cors = require('cors');
const express = require('express');
const { Server: SocketIOServer } = require('socket.io');

// Carga blindada de tiktok-live-connector (compatible con v1.x y v2.x)
let TikTokLib = null;
try {
  TikTokLib = require('tiktok-live-connector');
} catch (err) {
  console.warn('[TikTok] Libreria no cargada:', err && err.message ? err.message : err);
}
const TikTokConnectionClass =
  (TikTokLib && (TikTokLib.WebcastPushConnection || TikTokLib.TikTokLiveConnection)) || null;

// ============================================================================
// Configuracion Global y Seguridad
// ============================================================================

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_PATH = path.join(__dirname, 'database.json');
const DB_TMP_PATH = path.join(__dirname, 'database.json.tmp');

// PIN privado configurable por variable de entorno ADMIN_PIN (por defecto 2026)
const ADMIN_PIN = String(process.env.ADMIN_PIN || '2026').trim();
const ADMIN_PIN_HASH = crypto.createHash('sha256').update(ADMIN_PIN).digest();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const adminSessions = new Map();
const loginAttempts = new Map();
const seenGiftKeys = new Set();
const MAX_SEEN_GIFTS = 6000;
const chatCooldowns = new Map();
const vipUnlockUntil = new Map(); // uniqueId -> timestamp hasta cuando puede mandar Mensaje VIP
const vipUsedAfterGift = new Set(); // evita repetir el mismo desbloqueo infinito

const GAME_ORDER = ['tower', 'tug', 'vault', 'elevator', 'space'];
const GAME_NAMES = {
  tower: 'La Torre del Rey',
  tug: 'Guerra de Imperios',
  vault: 'La Boveda de Cristal',
  elevator: 'El Elevador Mortal',
  space: 'Carrera Espacial',
};

const AVATAR_PALETTE = [
  '#E11D48', '#2563EB', '#D97706', '#059669', '#7C3AED',
  '#DC2626', '#0284C7', '#CA8A04', '#0D9488', '#EA580C',
  '#4F46E5', '#EC4899', '#06B6D4', '#84CC16',
];

// ============================================================================
// Utilidades Puras y Sanitizacion
// ============================================================================

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function cleanText(input, maxLen = 60) {
  const s = String(input == null ? '' : input)
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ')
    .trim();
  return s.slice(0, maxLen) || 'Jugador';
}

function cleanUniqueId(input) {
  const raw = String(input == null ? '' : input)
    .replace(/^@+/, '')
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .toLowerCase();
  return raw.slice(0, 36) || `user_${crypto.randomBytes(3).toString('hex')}`;
}

function cleanAvatarUrl(input) {
  const s = String(input == null ? '' : input).trim();
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return '';
  } catch {
    return '';
  }
}

function normalizeForNlp(input) {
  return String(input == null ? '' : input)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function colorForUser(uniqueId) {
  let hash = 0;
  for (let i = 0; i < uniqueId.length; i += 1) {
    hash = ((hash << 5) - hash + uniqueId.charCodeAt(i)) | 0;
  }
  return AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
}

function formatCop(amount) {
  return `$${Math.round(amount || 0).toLocaleString('es-CO')} COP`;
}

function pickRandom(list) {
  return list[Math.floor(Math.random() * list.length)];
}

// ============================================================================
// Base de Datos Local JSON (Persistencia Blindada)
// ============================================================================

function defaultDb() {
  return {
    statsDate: todayIso(),
    roundNumber: 1,
    roundsCompletedInGame: 0,
    finance: {
      diamondsToday: 0,
      diamondsRound: 0,
      grossCopToday: 0,
      roundPoolCop: 0,
      loyaltyPoolCop: 0,
      creatorNetCopToday: 0,
      totalRoundsToday: 0,
    },
    settings: {
      copPerDiamond: 21,
      prizePoolPercent: 50,
      loyaltyReserveEnabled: true,
      loyaltyReservePercent: 10,
      roundDurationSeconds: 300, // 5 min por defecto (5, 10, 15 min configurables)
      activeGame: 'tower',
      afkAutoRotate: true,
      autoNewRoundEnabled: true,
      frenzyEnabled: true,
      frenzyThresholdSeconds: 60,
      manualMultiplier: 1,
      hypeGoalCoins: 300,
      hypeStormSeconds: 90,
      vipMinCoins: 20,
      aiHostEnabled: true,
      aiIdleChatterEnabled: true,
      streamAnnouncementsEnabled: true,
      loyaltyPointsEnabled: true,
      loyaltyChatBonusEnabled: true,
      loyaltyChatPoints: 2,
      loyaltyLikeBonusEnabled: true,
      loyaltyLikePointsPer10: 3,
      loyaltyGiftBonusEnabled: true,
      loyaltyGiftPointsPerCoin: 15,
      towerLikeThreshold: 25,
      towerShieldSeconds: 20,
      towerMaxLikeFloor: 5,
      shieldEnabled: true,
      missileKnockbackEnabled: true,
      likesClimbEnabled: true,
      tugTeamRedName: 'Colombia',
      tugTeamBlueName: 'Mexico',
      tugCoinForce: 50,
      tugLikeForce: 1,
      suddenDeathEnabled: true,
      suddenDeathSeconds: 30,
      vaultInitialHp: 1000,
      vaultMinDrillCoins: 50,
      vaultDrillCritMultiplier: 2,
      vaultDrillFreezeEnabled: true,
      elevatorWaveSeconds: 25,
      spaceFinishKm: 1000,
      spaceLikeKm: 2,
      spaceCoinKm: 50,
      roundWinnerDurationSec: 12,
      tickerMessage: '',
    },
    historicKing: null, // { uniqueId, nickname, avatarUrl, color, crowns, totalCoins }
    winnersHistory: [],
    loyaltyUsers: {},
    userMemory: {}, // memoria conversacional ligera por usuario
  };
}

function loadDatabase() {
  const base = defaultDb();
  try {
    if (!fs.existsSync(DB_PATH)) {
      return base;
    }
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      statsDate: typeof parsed.statsDate === 'string' ? parsed.statsDate : base.statsDate,
      roundNumber: Number.isFinite(parsed.roundNumber) ? Number(parsed.roundNumber) : 1,
      roundsCompletedInGame: Number.isFinite(parsed.roundsCompletedInGame)
        ? Number(parsed.roundsCompletedInGame)
        : 0,
      finance: Object.assign({}, base.finance, parsed.finance || {}),
      settings: Object.assign({}, base.settings, parsed.settings || {}),
      historicKing: parsed.historicKing || null,
      winnersHistory: Array.isArray(parsed.winnersHistory) ? parsed.winnersHistory.slice(0, 200) : [],
      loyaltyUsers: parsed.loyaltyUsers && typeof parsed.loyaltyUsers === 'object' ? parsed.loyaltyUsers : {},
      userMemory: parsed.userMemory && typeof parsed.userMemory === 'object' ? parsed.userMemory : {},
    };
  } catch (err) {
    console.error('[DB] Error leyendo database.json, iniciando limpio:', err && err.message ? err.message : err);
    return base;
  }
}

let db = loadDatabase();
if (!GAME_ORDER.includes(db.settings.activeGame)) {
  db.settings.activeGame = 'tower';
}
let dbDirty = false;

function markDirty() {
  dbDirty = true;
}

function saveDatabaseNow() {
  try {
    fs.writeFileSync(DB_TMP_PATH, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(DB_TMP_PATH, DB_PATH);
    dbDirty = false;
  } catch (err) {
    console.error('[DB] Error guardando database.json:', err && err.message ? err.message : err);
  }
}

// Guardado automatico cada 10 segundos
const autoSaveInterval = setInterval(() => {
  if (dbDirty) {
    saveDatabaseNow();
  }
}, 10000);

// ============================================================================
// Estado en Tiempo Real del Motor de 5 Juegos
// ============================================================================

let roundStatus = 'playing'; // playing | paused | ended
let roundTimeLeft = db.settings.roundDurationSeconds;
let lastFrenzyAnnounced = false;
let autoNewRoundAt = 0;

// Barra Hype Meter -> Tormenta Dorada x3
let hypeCoins = 0;
let goldenStormUntil = 0;

// Racha de victorias consecutivas
let lastWinnerId = null;
let currentWinStreak = 0;

// IA Anfitriona
let lastAiSpokeAt = Date.now();
let lastMemberWelcomeAt = 0;
let lastAiLine = {
  id: 'init',
  text: 'Bienvenidos a Arena Live Pro. Comenta yo o 1 para entrar a la accion.',
  priority: 2,
  isVip: false,
  vipUser: null,
  mood: 'hype',
  ts: Date.now(),
};

// Overlays publicos
let roundWinnerOverlay = null;
let loyaltyPodiumOverlay = null;
let vipBannerOverlay = null;

// Log interno para admin
const recentEvents = [];

// Juego 1: La Torre del Rey
const towerPlayers = new Map();
let towerKingId = null;

// Juego 2: Guerra de Imperios
const tugPlayers = new Map();
let tugPosition = 0; // -100 (Azul) a +100 (Rojo)
let tugRedScore = 0;
let tugBlueScore = 0;
let tugSuddenDeath = false;

// Juego 3: La Boveda de Cristal
const vaultAttackers = new Map();
let vaultCurrentHp = db.settings.vaultInitialHp;
let vaultFrozenUntil = 0;
let vaultFrozenBy = null;
let vaultLastHitBy = null;

// Juego 4: El Elevador Mortal
const elevatorPlayers = new Map();
let elevatorWaveTimer = db.settings.elevatorWaveSeconds;
let elevatorWaveCount = 0;

// Juego 5: Carrera Espacial
const spacePlayers = new Map();

// Conexion TikTok LIVE
let tiktokClient = null;
let tiktokConnected = false;
let tiktokConnecting = false;
let tiktokUsername = '';
let tiktokLastError = '';

// ============================================================================
// Funciones de Soporte y Estado
// ============================================================================

function addAdminLog(type, user, text, coins) {
  const entry = {
    id: crypto.randomBytes(4).toString('hex'),
    time: new Date().toLocaleTimeString('es-CO', { hour12: false }),
    type,
    user: cleanText(user, 28),
    text: cleanText(text, 150),
    coins,
  };
  recentEvents.unshift(entry);
  if (recentEvents.length > 50) recentEvents.length = 50;
  io.to('admin').emit('admin:event', entry);
}

function isGoldenStorm() {
  return Date.now() < goldenStormUntil;
}

function isFrenzy() {
  return (
    Boolean(db.settings.frenzyEnabled) &&
    roundStatus === 'playing' &&
    roundTimeLeft <= db.settings.frenzyThresholdSeconds &&
    roundTimeLeft > 0
  );
}

function getActiveMultiplier() {
  const storm = isGoldenStorm() ? 3 : 1;
  const frenzy = isFrenzy() ? 2 : 1;
  const manual = Number(db.settings.manualMultiplier) || 1;
  return Math.max(storm, frenzy, manual);
}

function getOrCreateLoyaltyUser(uniqueIdRaw, nicknameRaw, avatarRaw) {
  const uniqueId = cleanUniqueId(uniqueIdRaw);
  let user = db.loyaltyUsers[uniqueId];
  if (!user) {
    user = {
      uniqueId,
      nickname: cleanText(nicknameRaw || uniqueId, 24),
      avatarUrl: cleanAvatarUrl(avatarRaw),
      color: colorForUser(uniqueId),
      points: 0,
      likesRemainder: 0,
      totalLikes: 0,
      totalCoins: 0,
      totalMessages: 0,
      crowns: 0,
      lastActiveAt: Date.now(),
    };
    db.loyaltyUsers[uniqueId] = user;
  } else {
    if (nicknameRaw) user.nickname = cleanText(nicknameRaw, 24);
    const av = cleanAvatarUrl(avatarRaw);
    if (av) user.avatarUrl = av;
    if (!Number.isFinite(user.crowns)) user.crowns = 0;
    user.lastActiveAt = Date.now();
  }
  return user;
}

function getTopLoyalty(limit = 5) {
  return Object.values(db.loyaltyUsers)
    .sort((a, b) => b.points - a.points || b.lastActiveAt - a.lastActiveAt)
    .slice(0, limit)
    .map((u, idx) => ({
      rank: idx + 1,
      uniqueId: u.uniqueId,
      nickname: u.nickname,
      avatarUrl: u.avatarUrl,
      color: u.color,
      points: Math.round(u.points),
      crowns: u.crowns || 0,
    }));
}

function getUserLoyaltyRank(uniqueId) {
  const list = Object.values(db.loyaltyUsers).sort(
    (a, b) => b.points - a.points || b.lastActiveAt - a.lastActiveAt
  );
  const idx = list.findIndex((u) => u.uniqueId === uniqueId);
  return {
    rank: idx >= 0 ? idx + 1 : list.length + 1,
    points: idx >= 0 ? Math.round(list[idx].points) : 0,
    totalUsers: list.length,
    leader: list[0] || null,
  };
}

function isUserPlayingCurrentGame(uniqueId) {
  const g = db.settings.activeGame;
  if (g === 'tower') return towerPlayers.has(uniqueId);
  if (g === 'tug') return tugPlayers.has(uniqueId);
  if (g === 'vault') return vaultAttackers.has(uniqueId);
  if (g === 'elevator') return elevatorPlayers.has(uniqueId);
  if (g === 'space') return spacePlayers.has(uniqueId);
  return false;
}

function getCurrentGameLeader() {
  const g = db.settings.activeGame;
  if (g === 'tower') {
    const arr = Array.from(towerPlayers.values()).sort((a, b) => b.score - a.score || b.floor - a.floor);
    return arr[0] ? { uniqueId: arr[0].uniqueId, nickname: arr[0].nickname, score: Math.round(arr[0].score) } : null;
  }
  if (g === 'tug') {
    const team = tugPosition >= 0 ? 'red' : 'blue';
    const mvp = getTugTeamMvp(team);
    return mvp ? { uniqueId: mvp.uniqueId, nickname: mvp.nickname, score: mvp.contribution } : null;
  }
  if (g === 'vault') {
    const arr = Array.from(vaultAttackers.values()).sort((a, b) => b.damage - a.damage);
    return arr[0] ? { uniqueId: arr[0].uniqueId, nickname: arr[0].nickname, score: Math.round(arr[0].damage) } : null;
  }
  if (g === 'elevator') {
    const arr = Array.from(elevatorPlayers.values())
      .filter((p) => p.alive)
      .sort((a, b) => b.activity - a.activity);
    return arr[0] ? { uniqueId: arr[0].uniqueId, nickname: arr[0].nickname, score: Math.round(arr[0].activity) } : null;
  }
  if (g === 'space') {
    const arr = Array.from(spacePlayers.values()).sort((a, b) => b.distance - a.distance);
    return arr[0] ? { uniqueId: arr[0].uniqueId, nickname: arr[0].nickname, score: Math.round(arr[0].distance) } : null;
  }
  return null;
}

function emitFx(eventName, payload) {
  const msg = Object.assign({ type: eventName, ts: Date.now() }, payload || {});
  io.to('public').emit('fx:event', msg);
  io.to('admin').emit('fx:event', msg);
}

// ============================================================================
// IA Anfitriona Conversacional con Memoria Contextual
// ============================================================================

function aiSpeak(text, opts) {
  if (!db.settings.aiHostEnabled) return;
  const options = opts || {};
  const cleanMsg = cleanText(text, 220);
  if (!cleanMsg) return;

  const payload = {
    id: crypto.randomBytes(4).toString('hex'),
    text: cleanMsg,
    priority: options.priority === 1 ? 1 : 2,
    isVip: Boolean(options.isVip),
    vipUser: options.vipUser || null,
    mood: options.mood || 'hype',
    ts: Date.now(),
  };

  lastAiLine = payload;
  lastAiSpokeAt = Date.now();
  io.to('public').emit('ai:speak', payload);
  io.to('admin').emit('ai:speak', payload);
}

function getGameRulesSpeech(game) {
  if (game === 'tower') {
    return 'En La Torre del Rey escribe yo para entrar al piso 1. Cada 25 likes subes un piso hasta el 5, regalos medianos activan escudo y 100 monedas lanzan misil directo al trono.';
  }
  if (game === 'tug') {
    return `En Guerra de Imperios escribe ${db.settings.tugTeamRedName} o ${db.settings.tugTeamBlueName} para unirte. Tus likes empujan el nucleo y cada regalo dispara rayo laser.`;
  }
  if (game === 'vault') {
    return `En La Boveda de Cristal cada moneda baja energia y 50 monedas lanzan taladro critico doble. Quien de el golpe final se lleva la corona.`;
  }
  if (game === 'elevator') {
    return `En El Elevador Mortal escribe 1 para subir a la plataforma. Cada ${db.settings.elevatorWaveSeconds} segundos cae lava y elimina a los menos activos. Cualquier regalo te da escudo antilava o revive.`;
  }
  return `En Carrera Espacial tus likes dan turbo de ${db.settings.spaceLikeKm} kilometros, cada moneda da ${db.settings.spaceCoinKm} kilometros y lanza asteroides a los rivales. La meta es ${db.settings.spaceFinishKm} kilometros.`;
}

function processAiChatIntent(uniqueId, nickname, commentRaw, loyal) {
  if (!db.settings.aiHostEnabled) return;
  const norm = normalizeForNlp(commentRaw);
  if (!norm) return;

  // Memoria contextual ligera por usuario
  const mem = db.userMemory[uniqueId] || { lastIntent: '', greetings: 0, lastReplyAt: 0 };
  const now = Date.now();
  if (now - (mem.lastReplyAt || 0) < 9000) return; // evitar spam de respuestas al mismo usuario

  const playing = isUserPlayingCurrentGame(uniqueId);
  const rankInfo = getUserLoyaltyRank(uniqueId);
  const leader = getCurrentGameLeader();
  let reply = '';
  let mood = 'friendly';

  // 1. Agradecimiento / Follow (+15 pts de lealtad)
  if (/(te sigo|nuevo seguidor|ya te sigo|me gusta el live|buen live|que buen directo|excelente live|sigue asi)/.test(norm)) {
    if (db.settings.loyaltyPointsEnabled) {
      loyal.points += 15;
      markDirty();
    }
    reply = pickRandom([
      `Gracias por el apoyo ${nickname}, te sumo 15 puntos de gloria para el ranking.`,
      `Crack ${nickname}, bienvenido a la familia. Toma 15 puntos extra en la tabla.`,
    ]);
    mood = 'celebrate';
    mem.lastIntent = 'follow';
  }
  // 2. Dudas de reglas
  else if (/(como se juega|como juego|que hago|explica|ayuda|reglas|de que trata)/.test(norm)) {
    reply = `${nickname}, ${getGameRulesSpeech(db.settings.activeGame)}`;
    mood = 'guide';
    mem.lastIntent = 'rules';
  }
  // 3. Competencia y Ranking
  else if (/(quien gana|voy ganando|cuantos puntos tengo|mi puesto|ranking|top|tabla|voy primero)/.test(norm)) {
    const leaderTxt = leader ? `El lider actual de la ronda es ${leader.nickname}.` : 'La ronda espera un lider.';
    reply = `${nickname}, tienes ${rankInfo.points} puntos y vas puesto ${rankInfo.rank} en la sala. ${leaderTxt}`;
    mood = 'competitive';
    mem.lastIntent = 'rank';
  }
  // 4. Burla o pique
  else if (/(voy a ganar|soy el mejor|nadie me tumba|ez|facil|no pueden conmigo|los destruyo)/.test(norm)) {
    reply = pickRandom([
      `Oigan eso, ${nickname} dice que nadie lo tumba. Quien se atreve a frenarlo ahora mismo.`,
      `${nickname} viene picante en el chat. Demuestren en la arena quien manda en ${GAME_NAMES[db.settings.activeGame]}.`,
    ]);
    mood = 'hype';
    mem.lastIntent = 'trash_talk';
  }
  // 5. Saludos
  else if (/\b(hola|buenas|que tal|hey|saludos|hello|wenas|oli)\b/.test(norm)) {
    mem.greetings = (mem.greetings || 0) + 1;
    if (playing) {
      reply = pickRandom([
        `Que onda ${nickname}, ya te veo en la batalla. Sigue subiendo puntos.`,
        `Activo ${nickname}, dale tap tap a la pantalla para escalar rapido.`,
      ]);
    } else {
      reply = pickRandom([
        `Hola ${nickname}, bienvenido a ${GAME_NAMES[db.settings.activeGame]}. Escribe yo para entrar.`,
        `Buenas ${nickname}, la arena esta encendida. Manda 1 en el chat y compite por la corona.`,
      ]);
    }
    mem.lastIntent = 'greet';
  }

  if (reply) {
    mem.lastReplyAt = now;
    db.userMemory[uniqueId] = mem;
    markDirty();
    aiSpeak(reply, { priority: 2, mood });
  }
}

function maybeRunIdleAiChatter() {
  if (!db.settings.aiHostEnabled || !db.settings.aiIdleChatterEnabled) return;
  if (roundStatus !== 'playing') return;
  const now = Date.now();
  if (now - lastAiSpokeAt < 20000) return;

  const leader = getCurrentGameLeader();
  const gameName = GAME_NAMES[db.settings.activeGame];
  const remainingHype = Math.max(0, db.settings.hypeGoalCoins - hypeCoins);
  const kingRef = db.historicKing ? `La leyenda historica sigue siendo ${db.historicKing.nickname} con ${db.historicKing.crowns} coronas.` : '';

  const lines = [
    `Atencion sala, estamos en ${gameName}. Comenta 1 o yo para entrar gratis.`,
    leader
      ? `${leader.nickname} va dominando la ronda. Quien se anima a quitarle la corona.`
      : `La corona esta libre en ${gameName}. Entra ya y marca historia.`,
    `Faltan ${remainingHype} monedas comunitarias para desatar la Tormenta Dorada triple.`,
    kingRef || 'Recuerda que 20 monedas desbloquean tu mensaje VIP con voz en pantalla.',
    `Quedan ${Math.ceil(roundTimeLeft)} segundos de batalla. Cada like cuenta en el ranking.`,
  ].filter(Boolean);

  aiSpeak(pickRandom(lines), { priority: 2, mood: 'hype' });
}

// ============================================================================
// Contabilidad Privada COP (Solo accesible en admin.html)
// ============================================================================

function creditConfirmedDiamonds(coins) {
  if (!Number.isFinite(coins) || coins <= 0) return;
  const grossCop = coins * db.settings.copPerDiamond;
  const prizePct = clamp(db.settings.prizePoolPercent, 0, 100) / 100;
  const loyaltyPct = db.settings.loyaltyReserveEnabled
    ? clamp(db.settings.loyaltyReservePercent, 0, 40) / 100
    : 0;
  const effectiveLoyaltyPct = Math.min(loyaltyPct, Math.max(0, 1 - prizePct));
  const creatorPct = Math.max(0, 1 - prizePct - effectiveLoyaltyPct);

  db.finance.diamondsToday += coins;
  db.finance.diamondsRound += coins;
  db.finance.grossCopToday += grossCop;
  db.finance.roundPoolCop += grossCop * prizePct;
  db.finance.loyaltyPoolCop += grossCop * effectiveLoyaltyPct;
  db.finance.creatorNetCopToday += grossCop * creatorPct;
  markDirty();
}

function addHypeCoins(coins) {
  if (isGoldenStorm()) return;
  const goal = Math.max(20, Number(db.settings.hypeGoalCoins) || 300);
  hypeCoins += coins;
  if (hypeCoins >= goal) {
    hypeCoins = 0;
    const stormSec = clamp(Number(db.settings.hypeStormSeconds) || 90, 20, 240);
    goldenStormUntil = Date.now() + stormSec * 1000;
    addAdminLog('alert', 'Hype Meter', `TORMENTA DORADA x3 detonada por ${stormSec}s`);
    emitFx('golden_storm', { durationSec: stormSec, multiplier: 3 });
    aiSpeak(`Tormenta dorada activada. Durante ${stormSec} segundos todos los puntos y ataques valen el triple.`, {
      priority: 1,
      mood: 'celebrate',
    });
  }
}

// ============================================================================
// Helpers de Cada Juego
// ============================================================================

function getVaultLayer(currentHp, maxHp) {
  const pct = maxHp > 0 ? clamp((currentHp / maxHp) * 100, 0, 100) : 0;
  if (pct > 75) return { index: 4, name: 'Acero', pct };
  if (pct > 50) return { index: 3, name: 'Titanio', pct };
  if (pct > 25) return { index: 2, name: 'Laser', pct };
  return { index: 1, name: 'Cristal', pct };
}

function getTugTeamMvp(team) {
  const list = Array.from(tugPlayers.values())
    .filter((p) => p.team === team)
    .sort((a, b) => b.coinsSpent - a.coinsSpent || b.contribution - a.contribution);
  if (list.length === 0) return null;
  const top = list[0];
  return {
    uniqueId: top.uniqueId,
    nickname: top.nickname,
    avatarUrl: top.avatarUrl,
    color: top.color,
    coinsSpent: top.coinsSpent,
    contribution: Math.round(top.contribution),
  };
}

function getTowerPublicPlayers() {
  const now = Date.now();
  return Array.from(towerPlayers.values())
    .sort((a, b) => {
      if (a.uniqueId === towerKingId) return -1;
      if (b.uniqueId === towerKingId) return 1;
      return b.floor - a.floor || b.score - a.score || b.lastActiveAt - a.lastActiveAt;
    })
    .slice(0, 60)
    .map((p) => ({
      uniqueId: p.uniqueId,
      nickname: p.nickname,
      avatarUrl: p.avatarUrl,
      color: p.color,
      floor: p.floor,
      score: Math.round(p.score),
      coinsSpent: p.coinsSpent,
      shieldActive: p.shieldUntil > now,
      shieldRemaining: Math.max(0, Math.ceil((p.shieldUntil - now) / 1000)),
      isKing: p.uniqueId === towerKingId,
    }));
}

function getElevatorPublicPlayers() {
  return Array.from(elevatorPlayers.values())
    .sort((a, b) => {
      if (a.alive !== b.alive) return a.alive ? -1 : 1;
      return b.activity - a.activity;
    })
    .slice(0, 48)
    .map((p) => ({
      uniqueId: p.uniqueId,
      nickname: p.nickname,
      avatarUrl: p.avatarUrl,
      color: p.color,
      alive: p.alive,
      shield: p.shield,
      activity: Math.round(p.activity),
      coinsSpent: p.coinsSpent,
    }));
}

function getSpacePublicPlayers() {
  const goal = Math.max(100, Number(db.settings.spaceFinishKm) || 1000);
  return Array.from(spacePlayers.values())
    .sort((a, b) => b.distance - a.distance)
    .slice(0, 24)
    .map((p, idx) => ({
      rank: idx + 1,
      uniqueId: p.uniqueId,
      nickname: p.nickname,
      avatarUrl: p.avatarUrl,
      color: p.color,
      distance: Math.round(p.distance),
      progressPct: clamp((p.distance / goal) * 100, 0, 100),
      coinsSpent: p.coinsSpent,
    }));
}

// ============================================================================
// Construccion de Estado Publico (BLINDADO - CERO DINERO NI COMISIONES)
// ============================================================================

function buildPublicState() {
  const now = Date.now();
  if (roundWinnerOverlay && now > roundWinnerOverlay.expiresAt) roundWinnerOverlay = null;
  if (loyaltyPodiumOverlay && now > loyaltyPodiumOverlay.expiresAt) loyaltyPodiumOverlay = null;
  if (vipBannerOverlay && now > vipBannerOverlay.expiresAt) vipBannerOverlay = null;

  const king = towerKingId ? towerPlayers.get(towerKingId) || null : null;
  const redCount = Array.from(tugPlayers.values()).filter((p) => p.team === 'red').length;
  const blueCount = Array.from(tugPlayers.values()).filter((p) => p.team === 'blue').length;
  const aliveCount = Array.from(elevatorPlayers.values()).filter((p) => p.alive).length;
  const hypeGoal = Math.max(20, Number(db.settings.hypeGoalCoins) || 300);

  return {
    serverTime: now,
    activeGame: db.settings.activeGame,
    gameName: GAME_NAMES[db.settings.activeGame],
    roundNumber: db.roundNumber,
    roundStatus,
    timeLeft: Math.max(0, Math.ceil(roundTimeLeft)),
    duration: db.settings.roundDurationSeconds,
    isFrenzy: isFrenzy(),
    isGoldenStorm: isGoldenStorm(),
    goldenStormRemaining: Math.max(0, Math.ceil((goldenStormUntil - now) / 1000)),
    activeMultiplier: getActiveMultiplier(),
    manualMultiplier: db.settings.manualMultiplier,
    autoNewRoundIn: autoNewRoundAt > now ? Math.ceil((autoNewRoundAt - now) / 1000) : 0,
    afkAutoRotate: Boolean(db.settings.afkAutoRotate),
    tickerMessage: db.settings.tickerMessage || '',
    hype: {
      coins: hypeCoins,
      goal: hypeGoal,
      pct: clamp((hypeCoins / hypeGoal) * 100, 0, 100),
      stormActive: isGoldenStorm(),
      stormRemaining: Math.max(0, Math.ceil((goldenStormUntil - now) / 1000)),
    },
    historicKing: db.historicKing,
    streak: currentWinStreak >= 2 && lastWinnerId
      ? { uniqueId: lastWinnerId, count: currentWinStreak }
      : null,
    aiLine: lastAiLine,
    vipBanner: vipBannerOverlay,
    topLoyalty: getTopLoyalty(5),
    roundWinner: roundWinnerOverlay,
    loyaltyPodium: loyaltyPodiumOverlay,
    tiktokConnected,
    tiktokUsername: tiktokConnected ? tiktokUsername : '',
    tower: {
      players: getTowerPublicPlayers(),
      totalPlayers: towerPlayers.size,
      king: king
        ? {
            uniqueId: king.uniqueId,
            nickname: king.nickname,
            avatarUrl: king.avatarUrl,
            color: king.color,
            score: Math.round(king.score),
            shieldActive: king.shieldUntil > now,
            shieldRemaining: Math.max(0, Math.ceil((king.shieldUntil - now) / 1000)),
          }
        : null,
      likeThreshold: db.settings.towerLikeThreshold,
      shieldSeconds: db.settings.towerShieldSeconds,
      topScores: Array.from(towerPlayers.values())
        .sort((a, b) => b.score - a.score)
        .slice(0, 3)
        .map((p) => ({ uniqueId: p.uniqueId, nickname: p.nickname, score: Math.round(p.score) })),
    },
    tug: {
      teamRedName: db.settings.tugTeamRedName,
      teamBlueName: db.settings.tugTeamBlueName,
      position: Number(tugPosition.toFixed(2)),
      redScore: Math.round(tugRedScore),
      blueScore: Math.round(tugBlueScore),
      redCount,
      blueCount,
      suddenDeath: tugSuddenDeath,
      redMvp: getTugTeamMvp('red'),
      blueMvp: getTugTeamMvp('blue'),
      recentPlayers: Array.from(tugPlayers.values())
        .sort((a, b) => b.lastActiveAt - a.lastActiveAt)
        .slice(0, 24)
        .map((p) => ({
          uniqueId: p.uniqueId,
          nickname: p.nickname,
          avatarUrl: p.avatarUrl,
          color: p.color,
          team: p.team,
          coinsSpent: p.coinsSpent,
        })),
    },
    vault: {
      maxHp: db.settings.vaultInitialHp,
      currentHp: Math.max(0, Math.round(vaultCurrentHp)),
      layer: getVaultLayer(vaultCurrentHp, db.settings.vaultInitialHp),
      frozenActive: vaultFrozenUntil > now,
      frozenRemaining: Math.max(0, Math.ceil((vaultFrozenUntil - now) / 1000)),
      frozenBy: vaultFrozenUntil > now ? vaultFrozenBy : null,
      lastHitBy: vaultLastHitBy,
      topAttackers: Array.from(vaultAttackers.values())
        .sort((a, b) => b.damage - a.damage)
        .slice(0, 5)
        .map((a) => ({
          uniqueId: a.uniqueId,
          nickname: a.nickname,
          avatarUrl: a.avatarUrl,
          color: a.color,
          damage: Math.round(a.damage),
          coinsSpent: a.coinsSpent,
        })),
    },
    elevator: {
      players: getElevatorPublicPlayers(),
      aliveCount,
      totalPlayers: elevatorPlayers.size,
      waveTimer: Math.max(0, Math.ceil(elevatorWaveTimer)),
      waveInterval: db.settings.elevatorWaveSeconds,
      waveCount: elevatorWaveCount,
    },
    space: {
      finishKm: Math.max(100, Number(db.settings.spaceFinishKm) || 1000),
      likeKm: db.settings.spaceLikeKm,
      coinKm: db.settings.spaceCoinKm,
      players: getSpacePublicPlayers(),
      totalPlayers: spacePlayers.size,
    },
  };
}

function getActiveRoundPlayersAdmin() {
  const g = db.settings.activeGame;
  const now = Date.now();
  if (g === 'tower') {
    return Array.from(towerPlayers.values())
      .sort((a, b) => b.floor - a.floor || b.score - a.score)
      .slice(0, 50)
      .map((p) => ({
        uniqueId: p.uniqueId,
        nickname: p.nickname,
        game: 'tower',
        detail: `Piso ${p.floor}${p.uniqueId === towerKingId ? ' - REY' : ''}${p.shieldUntil > now ? ' - Escudo' : ''}`,
        score: Math.round(p.score),
        coinsSpent: p.coinsSpent,
        hasShield: p.shieldUntil > now,
      }));
  }
  if (g === 'tug') {
    return Array.from(tugPlayers.values())
      .sort((a, b) => b.coinsSpent - a.coinsSpent || b.contribution - a.contribution)
      .slice(0, 50)
      .map((p) => ({
        uniqueId: p.uniqueId,
        nickname: p.nickname,
        game: 'tug',
        detail: p.team === 'red' ? db.settings.tugTeamRedName : db.settings.tugTeamBlueName,
        score: Math.round(p.contribution),
        coinsSpent: p.coinsSpent,
        hasShield: false,
      }));
  }
  if (g === 'vault') {
    return Array.from(vaultAttackers.values())
      .sort((a, b) => b.damage - a.damage)
      .slice(0, 50)
      .map((a) => ({
        uniqueId: a.uniqueId,
        nickname: a.nickname,
        game: 'vault',
        detail: `Dano -${Math.round(a.damage)}`,
        score: Math.round(a.damage),
        coinsSpent: a.coinsSpent,
        hasShield: false,
      }));
  }
  if (g === 'elevator') {
    return Array.from(elevatorPlayers.values())
      .sort((a, b) => (a.alive === b.alive ? b.activity - a.activity : a.alive ? -1 : 1))
      .slice(0, 50)
      .map((p) => ({
        uniqueId: p.uniqueId,
        nickname: p.nickname,
        game: 'elevator',
        detail: `${p.alive ? 'Vivo' : 'Eliminado'}${p.shield ? ' - Escudo Antilava' : ''}`,
        score: Math.round(p.activity),
        coinsSpent: p.coinsSpent,
        hasShield: p.shield,
      }));
  }
  return Array.from(spacePlayers.values())
    .sort((a, b) => b.distance - a.distance)
    .slice(0, 50)
    .map((p) => ({
      uniqueId: p.uniqueId,
      nickname: p.nickname,
      game: 'space',
      detail: `${Math.round(p.distance)} km`,
      score: Math.round(p.distance),
      coinsSpent: p.coinsSpent,
      hasShield: false,
    }));
}

function buildAdminState() {
  return {
    publicState: buildPublicState(),
    finance: {
      diamondsToday: db.finance.diamondsToday,
      diamondsRound: db.finance.diamondsRound,
      grossCopToday: Math.round(db.finance.grossCopToday),
      roundPoolCop: Math.round(db.finance.roundPoolCop),
      loyaltyPoolCop: Math.round(db.finance.loyaltyPoolCop),
      creatorNetCopToday: Math.round(db.finance.creatorNetCopToday),
      totalRoundsToday: db.finance.totalRoundsToday,
      statsDate: db.statsDate,
    },
    settings: Object.assign({}, db.settings),
    activePlayers: getActiveRoundPlayersAdmin(),
    winnersHistory: db.winnersHistory,
    recentEvents,
    tiktok: {
      connected: tiktokConnected,
      connecting: tiktokConnecting,
      username: tiktokUsername,
      lastError: tiktokLastError,
    },
  };
}

function broadcastState() {
  const pub = buildPublicState();
  io.to('public').emit('state:update', pub);
  io.to('admin').emit('admin:state', Object.assign({}, buildAdminState(), { publicState: pub }));
}

// ============================================================================
// Cierre de Ronda, Rotacion AFK y Registro de Ganadores
// ============================================================================

function recordWinner(uniqueId, nickname, avatarUrl, color, game, reason) {
  const rewardCop = Math.round(db.finance.roundPoolCop);
  const uid = cleanUniqueId(uniqueId);
  const nick = cleanText(nickname, 24);
  const av = cleanAvatarUrl(avatarUrl);

  // Racha de victorias consecutivas
  if (lastWinnerId === uid) {
    currentWinStreak += 1;
  } else {
    lastWinnerId = uid;
    currentWinStreak = 1;
  }

  // Corona y Rey Historico
  const loyal = getOrCreateLoyaltyUser(uid, nick, av);
  loyal.crowns = (loyal.crowns || 0) + 1;
  loyal.points += 50;
  if (!db.historicKing || loyal.crowns >= (db.historicKing.crowns || 0)) {
    db.historicKing = {
      uniqueId: uid,
      nickname: nick,
      avatarUrl: av,
      color: color || loyal.color,
      crowns: loyal.crowns,
      totalCoins: loyal.totalCoins || 0,
    };
  }

  const record = {
    id: crypto.randomBytes(6).toString('hex'),
    uniqueId: uid,
    nickname: nick,
    avatarUrl: av,
    game,
    roundNumber: db.roundNumber,
    rewardCop,
    reason,
    timestamp: new Date().toISOString(),
    delivered: false,
  };
  db.winnersHistory.unshift(record);
  if (db.winnersHistory.length > 200) db.winnersHistory.length = 200;
  db.finance.totalRoundsToday += 1;
  db.roundsCompletedInGame = (db.roundsCompletedInGame || 0) + 1;

  const durSec = clamp(Math.round(Number(db.settings.roundWinnerDurationSec) || 12), 6, 30);
  // BLINDAJE PRIVACIDAD: en stream.html NO enviamos COP, solo Coronas y Gloria
  roundWinnerOverlay = {
    uniqueId: uid,
    nickname: nick,
    avatarUrl: av,
    color: color || loyal.color,
    game,
    gameName: GAME_NAMES[game],
    roundNumber: record.roundNumber,
    crowns: loyal.crowns,
    winStreak: currentWinStreak,
    reason,
    expiresAt: Date.now() + durSec * 1000,
  };

  autoNewRoundAt = db.settings.autoNewRoundEnabled ? Date.now() + (durSec + 1) * 1000 : 0;
  roundStatus = 'ended';

  addAdminLog('win', `@${uid}`, `Gano Ronda #${record.roundNumber} (${GAME_NAMES[game]}) - ${formatCop(rewardCop)}`);
  emitFx('round_winner', {
    uniqueId: uid,
    nickname: nick,
    game,
    crowns: loyal.crowns,
    winStreak: currentWinStreak,
    reason,
  });

  const streakTxt = currentWinStreak >= 2 ? ` Racha imparable de ${currentWinStreak} coronas seguidas.` : '';
  aiSpeak(`Victoria epica para ${nick} en ${GAME_NAMES[game]}.${streakTxt}`, { priority: 1, mood: 'celebrate' });

  saveDatabaseNow();
  broadcastState();
}

function resetGameBoard(game, advanceRound) {
  if (advanceRound) {
    db.roundNumber += 1;
    db.finance.diamondsRound = 0;
    db.finance.roundPoolCop = 0;
  }
  roundTimeLeft = db.settings.roundDurationSeconds;
  roundStatus = 'playing';
  lastFrenzyAnnounced = false;
  roundWinnerOverlay = null;
  autoNewRoundAt = 0;

  if (game === 'tower') {
    towerPlayers.clear();
    towerKingId = null;
  } else if (game === 'tug') {
    tugPlayers.clear();
    tugPosition = 0;
    tugRedScore = 0;
    tugBlueScore = 0;
    tugSuddenDeath = false;
  } else if (game === 'vault') {
    vaultAttackers.clear();
    vaultCurrentHp = db.settings.vaultInitialHp;
    vaultFrozenUntil = 0;
    vaultFrozenBy = null;
    vaultLastHitBy = null;
  } else if (game === 'elevator') {
    elevatorPlayers.clear();
    elevatorWaveTimer = Math.max(10, Number(db.settings.elevatorWaveSeconds) || 25);
    elevatorWaveCount = 0;
  } else if (game === 'space') {
    spacePlayers.clear();
  }
  markDirty();
  broadcastState();
}

function closeActiveRound(forceReason) {
  const game = db.settings.activeGame;

  if (game === 'tower') {
    const winner = Array.from(towerPlayers.values()).sort(
      (a, b) => b.score - a.score || b.floor - a.floor || b.coinsSpent - a.coinsSpent
    )[0];
    if (winner) {
      recordWinner(
        winner.uniqueId,
        winner.nickname,
        winner.avatarUrl,
        winner.color,
        'tower',
        forceReason || `Dominio del Trono (${Math.round(winner.score)} pts)`
      );
      return;
    }
  } else if (game === 'tug') {
    const diffPct = Math.abs(tugPosition);
    if (db.settings.suddenDeathEnabled && !forceReason && diffPct < 5 && !tugSuddenDeath) {
      const extraSec = clamp(Math.round(Number(db.settings.suddenDeathSeconds) || 30), 10, 120);
      tugSuddenDeath = true;
      roundTimeLeft = extraSec;
      roundStatus = 'playing';
      addAdminLog('alert', 'Imperios', `Muerte subita activada (+${extraSec}s extra)`);
      emitFx('sudden_death', { seconds: extraSec });
      aiSpeak(`Empate tecnico. Muerte subita de ${extraSec} segundos.`, { priority: 1, mood: 'competitive' });
      broadcastState();
      return;
    }
    const winTeam = tugPosition >= 0 ? 'red' : 'blue';
    const teamLabel = winTeam === 'red' ? db.settings.tugTeamRedName : db.settings.tugTeamBlueName;
    const mvp = getTugTeamMvp(winTeam);
    if (mvp) {
      recordWinner(mvp.uniqueId, mvp.nickname, mvp.avatarUrl, mvp.color, 'tug', forceReason || `MVP de ${teamLabel}`);
      return;
    }
  } else if (game === 'vault') {
    if (vaultLastHitBy) {
      const top = vaultAttackers.get(cleanUniqueId(vaultLastHitBy.uniqueId));
      recordWinner(
        vaultLastHitBy.uniqueId,
        vaultLastHitBy.nickname,
        vaultLastHitBy.avatarUrl,
        top ? top.color : colorForUser(vaultLastHitBy.uniqueId),
        'vault',
        forceReason || 'Golpe de cierre a la Boveda'
      );
      return;
    }
  } else if (game === 'elevator') {
    const alive = Array.from(elevatorPlayers.values())
      .filter((p) => p.alive)
      .sort((a, b) => b.activity - a.activity || b.coinsSpent - a.coinsSpent);
    const winner = alive[0] || Array.from(elevatorPlayers.values()).sort((a, b) => b.activity - a.activity)[0];
    if (winner) {
      recordWinner(
        winner.uniqueId,
        winner.nickname,
        winner.avatarUrl,
        winner.color,
        'elevator',
        forceReason || `Ultimo sobreviviente del Elevador`
      );
      return;
    }
  } else if (game === 'space') {
    const winner = Array.from(spacePlayers.values()).sort(
      (a, b) => b.distance - a.distance || b.coinsSpent - a.coinsSpent
    )[0];
    if (winner) {
      recordWinner(
        winner.uniqueId,
        winner.nickname,
        winner.avatarUrl,
        winner.color,
        'space',
        forceReason || `Campeon Galactico (${Math.round(winner.distance)} km)`
      );
      return;
    }
  }

  roundStatus = 'ended';
  autoNewRoundAt = db.settings.autoNewRoundEnabled ? Date.now() + 8000 : 0;
  addAdminLog('system', 'Sistema', `Ronda cerrada sin participantes en ${GAME_NAMES[game]}.`);
  broadcastState();
}

function triggerElevatorLavaWave() {
  const alive = Array.from(elevatorPlayers.values()).filter((p) => p.alive);
  if (alive.length <= 1) {
    elevatorWaveTimer = Math.max(10, Number(db.settings.elevatorWaveSeconds) || 25);
    return;
  }

  elevatorWaveCount += 1;
  // Evaluar los de menor actividad sin escudo antilava
  const vulnerable = alive.filter((p) => !p.shield).sort((a, b) => a.activity - b.activity);
  const protectedPlayers = alive.filter((p) => p.shield);

  // Consumir escudo de los protegidos
  protectedPlayers.forEach((p) => {
    p.shield = false;
  });

  const eliminateCount = Math.max(1, Math.ceil(vulnerable.length * 0.35));
  const eliminated = [];
  if (vulnerable.length > 0) {
    const toEliminate = vulnerable.slice(0, Math.min(eliminateCount, alive.length - 1));
    toEliminate.forEach((p) => {
      p.alive = false;
      eliminated.push(p.nickname);
    });
  }

  elevatorWaveTimer = Math.max(10, Number(db.settings.elevatorWaveSeconds) || 25);
  addAdminLog(
    'alert',
    'Elevador',
    `Ola de lava #${elevatorWaveCount}: ${eliminated.length} eliminados, ${protectedPlayers.length} protegidos por escudo.`
  );
  emitFx('lava_wave', {
    wave: elevatorWaveCount,
    eliminated,
    protectedCount: protectedPlayers.length,
  });

  if (eliminated.length > 0) {
    aiSpeak(`Ola de lava numero ${elevatorWaveCount}. ${eliminated.length} jugadores cayeron. Envia cualquier regalo para revivir.`, {
      priority: 1,
      mood: 'competitive',
    });
  }

  const survivors = Array.from(elevatorPlayers.values()).filter((p) => p.alive);
  if (survivors.length === 1) {
    const last = survivors[0];
    recordWinner(last.uniqueId, last.nickname, last.avatarUrl, last.color, 'elevator', 'Ultimo sobreviviente sobre la lava');
  } else {
    broadcastState();
  }
}

// ============================================================================
// Procesamiento de Eventos TikTok LIVE y Simulador
// ============================================================================

function handleMemberEvent(uniqueIdRaw, nicknameRaw, avatarRaw) {
  const uniqueId = cleanUniqueId(uniqueIdRaw);
  const nickname = cleanText(nicknameRaw || uniqueId, 24);
  const avatarUrl = cleanAvatarUrl(avatarRaw);
  getOrCreateLoyaltyUser(uniqueId, nickname, avatarUrl);

  const now = Date.now();
  if (db.settings.aiHostEnabled && now - lastMemberWelcomeAt >= 12000) {
    lastMemberWelcomeAt = now;
    aiSpeak(`Bienvenido ${nickname} a Arena Live Pro. Escribe yo para entrar a jugar.`, {
      priority: 2,
      mood: 'friendly',
    });
  }
}

function handleShareEvent(uniqueIdRaw, nicknameRaw, avatarRaw) {
  const uniqueId = cleanUniqueId(uniqueIdRaw);
  const nickname = cleanText(nicknameRaw || uniqueId, 24);
  const avatarUrl = cleanAvatarUrl(avatarRaw);
  const loyal = getOrCreateLoyaltyUser(uniqueId, nickname, avatarUrl);
  if (db.settings.loyaltyPointsEnabled) {
    loyal.points += 5;
    markDirty();
  }
  addAdminLog('system', `@${uniqueId}`, 'Compartio el directo (+5 pts)');
  aiSpeak(`Gracias por compartir el directo ${nickname}. Toma 5 puntos VIP.`, {
    priority: 2,
    mood: 'celebrate',
  });
}

function handleChatEvent(uniqueIdRaw, nicknameRaw, avatarRaw, commentRaw) {
  const uniqueId = cleanUniqueId(uniqueIdRaw);
  const nickname = cleanText(nicknameRaw || uniqueId, 24);
  const avatarUrl = cleanAvatarUrl(avatarRaw);
  const commentClean = cleanText(commentRaw, 140);
  const comment = normalizeForNlp(commentClean);
  const now = Date.now();

  const loyal = getOrCreateLoyaltyUser(uniqueId, nickname, avatarUrl);
  loyal.totalMessages += 1;

  // Verificar si el usuario tiene desbloqueado un Mensaje VIP con voz (20+ monedas)
  const vipUntil = vipUnlockUntil.get(uniqueId) || 0;
  if (vipUntil > now && !vipUsedAfterGift.has(uniqueId) && commentClean.length >= 2) {
    vipUsedAfterGift.add(uniqueId);
    vipUnlockUntil.delete(uniqueId);
    vipBannerOverlay = {
      uniqueId,
      nickname,
      avatarUrl,
      color: loyal.color,
      message: commentClean,
      expiresAt: now + 9000,
    };
    addAdminLog('alert', `VIP @${uniqueId}`, commentClean);
    emitFx('vip_message', { uniqueId, nickname, message: commentClean });
    aiSpeak(`Mensaje VIP de ${nickname}: ${commentClean}`, {
      priority: 1,
      isVip: true,
      vipUser: nickname,
      mood: 'celebrate',
    });
    broadcastState();
  }

  // Cooldown anti-spam de 5s para puntos de chat
  const lastChatPt = chatCooldowns.get(uniqueId) || 0;
  if (
    db.settings.loyaltyPointsEnabled &&
    db.settings.loyaltyChatBonusEnabled &&
    now - lastChatPt >= 5000
  ) {
    loyal.points += Math.max(0, Number(db.settings.loyaltyChatPoints) || 2);
    chatCooldowns.set(uniqueId, now);
    markDirty();
  }

  const game = db.settings.activeGame;

  if (game === 'tower' && ['1', 'yo', 'entrar', 'in'].includes(comment)) {
    if (!towerPlayers.has(uniqueId)) {
      towerPlayers.set(uniqueId, {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        floor: 1,
        likesBuffer: 0,
        score: 0,
        coinsSpent: 0,
        shieldUntil: 0,
        joinedAt: now,
        lastActiveAt: now,
      });
      addAdminLog('join', `@${uniqueId}`, 'Entro a La Torre del Rey (Piso 1)');
      emitFx('join', { uniqueId, nickname, avatarUrl, color: loyal.color, game: 'tower' });
    }
  } else if (game === 'tug') {
    const redKey = normalizeForNlp(db.settings.tugTeamRedName);
    const blueKey = normalizeForNlp(db.settings.tugTeamBlueName);
    const isRed = comment.includes('rojo') || comment.includes('red') || (redKey && comment.includes(redKey));
    const isBlue = comment.includes('azul') || comment.includes('blue') || (blueKey && comment.includes(blueKey));
    if (isRed || isBlue) {
      const team = isRed ? 'red' : 'blue';
      const existing = tugPlayers.get(uniqueId);
      if (!existing) {
        tugPlayers.set(uniqueId, {
          uniqueId,
          nickname,
          avatarUrl,
          color: loyal.color,
          team,
          contribution: 0,
          coinsSpent: 0,
          lastActiveAt: now,
        });
        addAdminLog('join', `@${uniqueId}`, `Se unio a ${team === 'red' ? db.settings.tugTeamRedName : db.settings.tugTeamBlueName}`);
        emitFx('join', { uniqueId, nickname, avatarUrl, color: loyal.color, team, game: 'tug' });
      } else {
        existing.team = team;
        existing.lastActiveAt = now;
      }
    }
  } else if (game === 'elevator' && ['1', 'yo', 'entrar', 'subir'].includes(comment)) {
    if (!elevatorPlayers.has(uniqueId)) {
      elevatorPlayers.set(uniqueId, {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        alive: true,
        shield: false,
        activity: 10,
        coinsSpent: 0,
        lastActiveAt: now,
      });
      addAdminLog('join', `@${uniqueId}`, 'Subio al Elevador Mortal');
      emitFx('join', { uniqueId, nickname, avatarUrl, color: loyal.color, game: 'elevator' });
    }
  } else if (game === 'space' && ['1', 'yo', 'entrar', 'turbo', 'nave'].includes(comment)) {
    if (!spacePlayers.has(uniqueId)) {
      spacePlayers.set(uniqueId, {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        distance: 0,
        coinsSpent: 0,
        lastActiveAt: now,
      });
      addAdminLog('join', `@${uniqueId}`, 'Despego en Carrera Espacial');
      emitFx('join', { uniqueId, nickname, avatarUrl, color: loyal.color, game: 'space' });
    }
  }

  // Consultar intencion de la IA Anfitriona
  processAiChatIntent(uniqueId, nickname, commentClean, loyal);
}

function handleLikeEvent(uniqueIdRaw, nicknameRaw, avatarRaw, likeCountRaw) {
  const likeCount = clamp(Math.round(Number(likeCountRaw) || 1), 1, 500);
  const uniqueId = cleanUniqueId(uniqueIdRaw);
  const nickname = cleanText(nicknameRaw || uniqueId, 24);
  const avatarUrl = cleanAvatarUrl(avatarRaw);
  const now = Date.now();
  const mult = getActiveMultiplier();

  const loyal = getOrCreateLoyaltyUser(uniqueId, nickname, avatarUrl);
  loyal.totalLikes += likeCount;
  if (db.settings.loyaltyPointsEnabled && db.settings.loyaltyLikeBonusEnabled) {
    loyal.likesRemainder += likeCount;
    if (loyal.likesRemainder >= 10) {
      const batches = Math.floor(loyal.likesRemainder / 10);
      loyal.points += batches * Math.max(0, Number(db.settings.loyaltyLikePointsPer10) || 3);
      loyal.likesRemainder %= 10;
    }
  }
  markDirty();

  const game = db.settings.activeGame;

  if (game === 'tower') {
    if (!db.settings.likesClimbEnabled) return;
    let p = towerPlayers.get(uniqueId);
    if (!p) {
      p = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        floor: 1,
        likesBuffer: 0,
        score: 0,
        coinsSpent: 0,
        shieldUntil: 0,
        joinedAt: now,
        lastActiveAt: now,
      };
      towerPlayers.set(uniqueId, p);
    }
    p.lastActiveAt = now;
    p.likesBuffer += likeCount * mult;
    const threshold = Math.max(5, Number(db.settings.towerLikeThreshold) || 25);
    const maxLikeFloor = clamp(Number(db.settings.towerMaxLikeFloor) || 5, 2, 9);
    let climbed = 0;
    while (p.likesBuffer >= threshold) {
      p.likesBuffer -= threshold;
      if (p.floor < maxLikeFloor) {
        p.floor += 1;
        climbed += 1;
      }
    }
    if (climbed > 0) {
      emitFx('climb', { uniqueId, nickname, floor: p.floor, delta: climbed });
    }
  } else if (game === 'tug') {
    let p = tugPlayers.get(uniqueId);
    if (!p) {
      const redCount = Array.from(tugPlayers.values()).filter((x) => x.team === 'red').length;
      const blueCount = Array.from(tugPlayers.values()).filter((x) => x.team === 'blue').length;
      p = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        team: redCount <= blueCount ? 'red' : 'blue',
        contribution: 0,
        coinsSpent: 0,
        lastActiveAt: now,
      };
      tugPlayers.set(uniqueId, p);
    }
    const force = likeCount * (Number(db.settings.tugLikeForce) || 1) * mult;
    p.contribution += force;
    p.lastActiveAt = now;
    if (p.team === 'red') {
      tugRedScore += force;
      tugPosition = clamp(tugPosition + force * 0.08, -100, 100);
    } else {
      tugBlueScore += force;
      tugPosition = clamp(tugPosition - force * 0.08, -100, 100);
    }
  } else if (game === 'elevator') {
    let p = elevatorPlayers.get(uniqueId);
    if (!p) {
      p = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        alive: true,
        shield: false,
        activity: 0,
        coinsSpent: 0,
        lastActiveAt: now,
      };
      elevatorPlayers.set(uniqueId, p);
    }
    if (p.alive) {
      p.activity += likeCount * mult;
      p.lastActiveAt = now;
    }
  } else if (game === 'space') {
    if (roundStatus !== 'playing') return;
    let p = spacePlayers.get(uniqueId);
    if (!p) {
      p = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        distance: 0,
        coinsSpent: 0,
        lastActiveAt: now,
      };
      spacePlayers.set(uniqueId, p);
    }
    const km = Math.max(1, Number(db.settings.spaceLikeKm) || 2) * mult * clamp(Math.ceil(likeCount / 10), 1, 5);
    p.distance += km;
    p.lastActiveAt = now;
    const goal = Math.max(100, Number(db.settings.spaceFinishKm) || 1000);
    if (p.distance >= goal) {
      recordWinner(uniqueId, nickname, avatarUrl, loyal.color, 'space', `Cruzo la meta de ${goal} km`);
    }
  }
}

function handleConfirmedGift(uniqueIdRaw, nicknameRaw, avatarRaw, giftNameRaw, coinsRaw) {
  const coins = Math.max(1, Math.round(Number(coinsRaw) || 1));
  const uniqueId = cleanUniqueId(uniqueIdRaw);
  const nickname = cleanText(nicknameRaw || uniqueId, 24);
  const avatarUrl = cleanAvatarUrl(avatarRaw);
  const giftName = cleanText(giftNameRaw || 'Regalo', 28);
  const now = Date.now();
  const mult = getActiveMultiplier();

  // 1. Contabilidad privada exacta (solo regalos confirmados!)
  creditConfirmedDiamonds(coins);

  // 2. Barra Hype Meter comunitaria
  addHypeCoins(coins);

  // 3. Puntos de fidelizacion
  const loyal = getOrCreateLoyaltyUser(uniqueId, nickname, avatarUrl);
  if (db.settings.loyaltyPointsEnabled && db.settings.loyaltyGiftBonusEnabled) {
    loyal.points += coins * Math.max(0, Number(db.settings.loyaltyGiftPointsPerCoin) || 15);
  }
  loyal.totalCoins += coins;
  markDirty();

  // 4. Desbloquear Mensaje VIP por Voz si el regalo es >= vipMinCoins (defecto 20)
  const vipMin = Math.max(5, Number(db.settings.vipMinCoins) || 20);
  if (coins >= vipMin) {
    vipUnlockUntil.set(uniqueId, now + 60000);
    vipUsedAfterGift.delete(uniqueId);
    emitFx('vip_unlocked', { uniqueId, nickname, coins });
    aiSpeak(`${nickname} desbloqueo mensaje VIP con voz. Tu proximo comentario saldra en pantalla dorada.`, {
      priority: 1,
      mood: 'celebrate',
    });
  }

  // 5. Alerta sonora en admin.html para regalos grandes (>= 100 monedas)
  if (coins >= 100) {
    io.to('admin').emit('admin:big_gift', {
      uniqueId,
      nickname,
      giftName,
      coins,
      time: new Date().toLocaleTimeString('es-CO', { hour12: false }),
    });
  }

  addAdminLog('gift', `@${uniqueId}`, `${giftName} (${coins} monedas)${mult > 1 ? ` [x${mult}]` : ''}`, coins);

  const game = db.settings.activeGame;

  if (game === 'tower') {
    let p = towerPlayers.get(uniqueId);
    if (!p) {
      p = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        floor: 1,
        likesBuffer: 0,
        score: 0,
        coinsSpent: 0,
        shieldUntil: 0,
        joinedAt: now,
        lastActiveAt: now,
      };
      towerPlayers.set(uniqueId, p);
    }
    p.coinsSpent += coins;
    p.lastActiveAt = now;
    p.nickname = nickname;
    if (avatarUrl) p.avatarUrl = avatarUrl;

    if (coins >= 100) {
      const prevKing = towerKingId ? towerPlayers.get(towerKingId) || null : null;
      let outcome = 'direct_take';
      if (prevKing && prevKing.uniqueId !== uniqueId) {
        if (prevKing.shieldUntil > now) {
          prevKing.shieldUntil = 0;
          prevKing.floor = 7;
          towerKingId = null;
          p.floor = Math.min(9, Math.max(p.floor, 8));
          outcome = 'shield_break';
        } else {
          prevKing.floor = db.settings.missileKnockbackEnabled ? 1 : 8;
          towerKingId = uniqueId;
          p.floor = 10;
        }
      } else {
        towerKingId = uniqueId;
        p.floor = 10;
      }
      emitFx('missile', {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        coins,
        outcome,
        giftName,
      });
      aiSpeak(
        outcome === 'shield_break'
          ? `Impacto brutal de ${nickname}. Rompio el escudo del rey.`
          : `Misil directo de ${nickname}. Nuevo rey en el trono.`,
        { priority: 1, mood: 'hype' }
      );
    } else if (coins >= 10) {
      const fromFloor = p.floor;
      p.floor = Math.min(10, p.floor + 4);
      const shieldGranted = Boolean(db.settings.shieldEnabled);
      if (shieldGranted) {
        p.shieldUntil = now + (Number(db.settings.towerShieldSeconds) || 20) * 1000;
      }
      if (p.floor === 10) {
        if (!towerKingId || towerKingId === uniqueId) {
          towerKingId = uniqueId;
        } else {
          const king = towerPlayers.get(towerKingId);
          if (king && king.shieldUntil <= now) {
            king.floor = 8;
            towerKingId = uniqueId;
          } else {
            p.floor = 9;
          }
        }
      }
      emitFx(shieldGranted ? 'gift_shield' : 'gift_small', {
        uniqueId,
        nickname,
        coins,
        fromFloor,
        toFloor: p.floor,
        shieldSeconds: shieldGranted ? db.settings.towerShieldSeconds : 0,
      });
    } else {
      const fromFloor = p.floor;
      p.floor = Math.min(10, p.floor + coins);
      if (p.floor === 10) {
        if (!towerKingId || towerKingId === uniqueId) {
          towerKingId = uniqueId;
        } else {
          const king = towerPlayers.get(towerKingId);
          if (king && king.shieldUntil > now) {
            p.floor = 9;
          } else if (king) {
            king.floor = 9;
            towerKingId = uniqueId;
          }
        }
      }
      emitFx('gift_small', { uniqueId, nickname, coins, fromFloor, toFloor: p.floor });
    }
  } else if (game === 'tug') {
    let p = tugPlayers.get(uniqueId);
    if (!p) {
      const redCount = Array.from(tugPlayers.values()).filter((x) => x.team === 'red').length;
      const blueCount = Array.from(tugPlayers.values()).filter((x) => x.team === 'blue').length;
      p = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        team: redCount <= blueCount ? 'red' : 'blue',
        contribution: 0,
        coinsSpent: 0,
        lastActiveAt: now,
      };
      tugPlayers.set(uniqueId, p);
    }
    const force = coins * (Number(db.settings.tugCoinForce) || 50) * mult;
    p.coinsSpent += coins;
    p.contribution += force;
    p.lastActiveAt = now;
    if (p.team === 'red') {
      tugRedScore += force;
      tugPosition = clamp(tugPosition + clamp(coins * 0.65 * mult, 1.5, 42), -100, 100);
    } else {
      tugBlueScore += force;
      tugPosition = clamp(tugPosition - clamp(coins * 0.65 * mult, 1.5, 42), -100, 100);
    }
    emitFx('tug_laser', { uniqueId, nickname, team: p.team, coins, force, big: coins >= 100 });
  } else if (game === 'vault') {
    if (roundStatus !== 'playing') return;
    if (db.settings.vaultDrillFreezeEnabled && vaultFrozenUntil > now && vaultFrozenBy && vaultFrozenBy.uniqueId !== uniqueId) {
      emitFx('vault_frozen_block', { uniqueId, nickname });
      return;
    }
    const minDrill = Math.max(10, Number(db.settings.vaultMinDrillCoins) || 50);
    const critMult = clamp(Number(db.settings.vaultDrillCritMultiplier) || 2, 1, 4);
    const isCrit = coins >= minDrill;
    const damage = isCrit ? Math.round(coins * mult * critMult) : Math.round(coins * mult);

    let a = vaultAttackers.get(uniqueId);
    if (!a) {
      a = { uniqueId, nickname, avatarUrl, color: loyal.color, damage: 0, coinsSpent: 0, lastActiveAt: now };
      vaultAttackers.set(uniqueId, a);
    }
    a.damage += damage;
    a.coinsSpent += coins;
    a.lastActiveAt = now;

    vaultCurrentHp = Math.max(0, vaultCurrentHp - damage);
    vaultLastHitBy = { uniqueId, nickname, avatarUrl, damage };
    if (isCrit && db.settings.vaultDrillFreezeEnabled) {
      vaultFrozenUntil = now + 3000;
      vaultFrozenBy = { uniqueId, nickname };
    }
    emitFx(isCrit ? 'vault_drill' : 'vault_hit', {
      uniqueId,
      nickname,
      damage,
      remainingHp: Math.round(vaultCurrentHp),
      critical: isCrit,
    });
    if (isCrit) {
      aiSpeak(`Taladro critico de ${nickname}. Menos ${damage} de energia.`, { priority: 1, mood: 'hype' });
    }
    if (vaultCurrentHp <= 0) {
      recordWinner(uniqueId, nickname, avatarUrl, loyal.color, 'vault', 'Golpe final a la Boveda de Cristal');
    }
  } else if (game === 'elevator') {
    let p = elevatorPlayers.get(uniqueId);
    let revived = false;
    if (!p) {
      p = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        alive: true,
        shield: true,
        activity: coins * 20,
        coinsSpent: coins,
        lastActiveAt: now,
      };
      elevatorPlayers.set(uniqueId, p);
    } else {
      if (!p.alive) {
        p.alive = true;
        revived = true;
      }
      p.shield = true;
      p.activity += coins * 20 * mult;
      p.coinsSpent += coins;
      p.lastActiveAt = now;
    }
    emitFx('elevator_save', { uniqueId, nickname, revived, coins });
    if (revived) {
      aiSpeak(`${nickname} revivio sobre la lava con escudo antilava.`, { priority: 1, mood: 'celebrate' });
    }
  } else if (game === 'space') {
    if (roundStatus !== 'playing') return;
    let p = spacePlayers.get(uniqueId);
    if (!p) {
      p = { uniqueId, nickname, avatarUrl, color: loyal.color, distance: 0, coinsSpent: 0, lastActiveAt: now };
      spacePlayers.set(uniqueId, p);
    }
    const boostKm = coins * Math.max(5, Number(db.settings.spaceCoinKm) || 50) * mult;
    p.distance += boostKm;
    p.coinsSpent += coins;
    p.lastActiveAt = now;

    // Lanzar asteroide a un rival que vaya adelante
    let hitRival = null;
    const rivalsAhead = Array.from(spacePlayers.values())
      .filter((r) => r.uniqueId !== uniqueId && r.distance >= p.distance - boostKm)
      .sort((a, b) => b.distance - a.distance);
    if (rivalsAhead.length > 0) {
      hitRival = rivalsAhead[0];
      const slowKm = clamp(coins * 12, 15, 140);
      hitRival.distance = Math.max(0, hitRival.distance - slowKm);
    }

    emitFx('space_turbo', {
      uniqueId,
      nickname,
      boostKm,
      coins,
      hitRival: hitRival ? hitRival.nickname : null,
    });

    const goal = Math.max(100, Number(db.settings.spaceFinishKm) || 1000);
    if (p.distance >= goal) {
      recordWinner(uniqueId, nickname, avatarUrl, loyal.color, 'space', `Cruzo la meta de ${goal} km con Turbo`);
    }
  }
}

// ============================================================================
// Conexion Blindada a TikTok LIVE Connector (Cero Crashes)
// ============================================================================

async function disconnectTikTok() {
  if (tiktokClient) {
    try {
      await tiktokClient.disconnect();
    } catch {
      // Ignorar si ya estaba cerrado
    }
    tiktokClient = null;
  }
  tiktokConnected = false;
  tiktokConnecting = false;
  tiktokUsername = '';
  broadcastState();
}

async function connectTikTok(rawUsername) {
  const cleanUser = cleanUniqueId(rawUsername);
  if (!cleanUser) {
    return { ok: false, error: 'Ingresa un usuario valido de TikTok.' };
  }
  if (!TikTokConnectionClass) {
    tiktokLastError = 'tiktok-live-connector no esta disponible en este servidor.';
    return { ok: false, error: tiktokLastError };
  }

  await disconnectTikTok();
  tiktokConnecting = true;
  tiktokUsername = cleanUser;
  tiktokLastError = '';
  broadcastState();

  try {
    const connection = new TikTokConnectionClass(cleanUser, {
      processInitialData: false,
      enableExtendedGiftInfo: true,
    });

    connection.on('chat', (data) => {
      try {
        handleChatEvent(
          data && (data.uniqueId || (data.user && data.user.uniqueId)),
          data && (data.nickname || (data.user && data.user.nickname)),
          data && (data.profilePictureUrl || (data.user && data.user.profilePicture && data.user.profilePicture.urls && data.user.profilePicture.urls[0])),
          data && data.comment
        );
        broadcastState();
      } catch (err) {
        console.error('[TikTok chat]', err && err.message ? err.message : err);
      }
    });

    connection.on('like', (data) => {
      try {
        handleLikeEvent(
          data && (data.uniqueId || (data.user && data.user.uniqueId)),
          data && (data.nickname || (data.user && data.user.nickname)),
          data && (data.profilePictureUrl || (data.user && data.user.profilePicture && data.user.profilePicture.urls && data.user.profilePicture.urls[0])),
          data && data.likeCount
        );
        broadcastState();
      } catch (err) {
        console.error('[TikTok like]', err && err.message ? err.message : err);
      }
    });

    connection.on('member', (data) => {
      try {
        handleMemberEvent(
          data && (data.uniqueId || (data.user && data.user.uniqueId)),
          data && (data.nickname || (data.user && data.user.nickname)),
          data && (data.profilePictureUrl || (data.user && data.user.profilePicture && data.user.profilePicture.urls && data.user.profilePicture.urls[0]))
        );
      } catch (err) {
        console.error('[TikTok member]', err && err.message ? err.message : err);
      }
    });

    connection.on('share', (data) => {
      try {
        handleShareEvent(
          data && (data.uniqueId || (data.user && data.user.uniqueId)),
          data && (data.nickname || (data.user && data.user.nickname)),
          data && (data.profilePictureUrl || (data.user && data.user.profilePicture && data.user.profilePicture.urls && data.user.profilePicture.urls[0]))
        );
      } catch (err) {
        console.error('[TikTok share]', err && err.message ? err.message : err);
      }
    });

    connection.on('gift', (data) => {
      try {
        const giftType = Number(data && (data.giftType != null ? data.giftType : data.giftDetails && data.giftDetails.giftType));
        const repeatEnd = Boolean(data && data.repeatEnd);
        const repeatCount = Math.max(1, Number(data && data.repeatCount) || 1);
        const diamondCount = Math.max(1, Number(data && (data.diamondCount != null ? data.diamondCount : data.giftDetails && data.giftDetails.diamondCount)) || 1);
        const uid = data && (data.uniqueId || (data.user && data.user.uniqueId)) || 'espectador';
        const nick = data && (data.nickname || (data.user && data.user.nickname)) || 'Jugador';
        const av = data && (data.profilePictureUrl || (data.user && data.user.profilePicture && data.user.profilePicture.urls && data.user.profilePicture.urls[0])) || '';
        const giftName = data && (data.giftName || (data.giftDetails && data.giftDetails.giftName)) || 'Regalo';
        const totalCoins = diamondCount * repeatCount;

        // DEDUPLICACION ESTRICTA DE RACHAS: solo procesar cuando repeatEnd === true
        if (giftType === 1 && !repeatEnd) {
          emitFx('combo_progress', {
            uniqueId: cleanUniqueId(uid),
            nickname: cleanText(nick, 24),
            giftName: cleanText(giftName, 24),
            repeatCount,
          });
          addAdminLog('combo', `@${uid}`, `Combo en curso: ${giftName} x${repeatCount} (esperando repeatEnd)`);
          return;
        }

        const dedupeKey = `${data && data.msgId || ''}|${uid}|${data && data.giftId || giftName}|${data && data.groupId || ''}|${repeatCount}|${repeatEnd}`;
        if (data && data.msgId && seenGiftKeys.has(dedupeKey)) {
          return;
        }
        seenGiftKeys.add(dedupeKey);
        if (seenGiftKeys.size > MAX_SEEN_GIFTS) {
          const first = seenGiftKeys.values().next().value;
          if (first) seenGiftKeys.delete(first);
        }

        handleConfirmedGift(uid, nick, av, giftName, totalCoins);
        broadcastState();
      } catch (err) {
        console.error('[TikTok gift]', err && err.message ? err.message : err);
      }
    });

    connection.on('disconnected', () => {
      tiktokConnected = false;
      tiktokConnecting = false;
      addAdminLog('system', 'TikTok LIVE', `Desconectado de @${cleanUser}`);
      broadcastState();
    });

    connection.on('error', (err) => {
      tiktokLastError = err && err.message ? String(err.message) : String(err || 'Error de red');
      addAdminLog('system', 'TikTok LIVE', `Aviso de red: ${tiktokLastError}`);
      broadcastState();
    });

    await connection.connect();
    tiktokClient = connection;
    tiktokConnected = true;
    tiktokConnecting = false;
    tiktokLastError = '';
    addAdminLog('system', 'TikTok LIVE', `Conectado en vivo a @${cleanUser}`);
    broadcastState();
    return { ok: true };
  } catch (err) {
    tiktokConnected = false;
    tiktokConnecting = false;
    tiktokLastError = err && err.message ? String(err.message) : 'El usuario no esta en vivo o TikTok rechazo la conexion.';
    addAdminLog('system', 'TikTok LIVE', `Sin conexion con @${cleanUser}: ${tiktokLastError}`);
    broadcastState();
    return { ok: false, error: tiktokLastError };
  }
}

// ============================================================================
// Simulador Completo de Eventos
// ============================================================================

const SIM_USERS = [
  { id: 'camilo_gg', name: 'Camilo Gamer' },
  { id: 'valen_pro', name: 'Valen Stream' },
  { id: 'sebas_mvp', name: 'Sebas MVP' },
  { id: 'lucia_fps', name: 'Lucia Nova' },
  { id: 'mateo_king', name: 'Mateo King' },
  { id: 'sofia_x', name: 'Sofia Blitz' },
  { id: 'andres_99', name: 'Andres 99' },
  { id: 'daniela_live', name: 'Daniela Live' },
  { id: 'felipe_col', name: 'Felipe COL' },
  { id: 'isabella_mx', name: 'Isabella MX' },
  { id: 'juank_arena', name: 'JuanK Arena' },
  { id: 'mariana_vip', name: 'Mariana Star' },
];

function pickSimUser() {
  return pickRandom(SIM_USERS);
}

function runSimulatorAction(action) {
  const game = db.settings.activeGame;

  if (action === 'sim_join_10') {
    const subset = SIM_USERS.slice().sort(() => Math.random() - 0.5).slice(0, 10);
    subset.forEach((u, i) => {
      const cmd = game === 'tug' ? (i % 2 === 0 ? 'rojo' : 'azul') : '1';
      handleChatEvent(u.id, u.name, '', cmd);
    });
    if (game === 'vault') {
      addAdminLog('join', 'Simulador', '10 atacantes entraron listos para la Boveda.');
    }
    broadcastState();
    return;
  }

  if (action === 'sim_likes') {
    SIM_USERS.slice(0, 6).forEach((u) => {
      handleLikeEvent(u.id, u.name, '', 25 + Math.floor(Math.random() * 35));
    });
    addAdminLog('like', 'Simulador', 'Rafaga de likes aplicada.');
    broadcastState();
    return;
  }

  if (action === 'sim_rose') {
    const u = pickSimUser();
    handleConfirmedGift(u.id, u.name, '', 'Rosa', 1);
    broadcastState();
    return;
  }

  if (action === 'sim_shield') {
    const u = pickSimUser();
    handleConfirmedGift(u.id, u.name, '', 'Corazon / GG', 30);
    broadcastState();
    return;
  }

  if (action === 'sim_missile') {
    const u = pickSimUser();
    handleConfirmedGift(u.id, u.name, '', 'Misil Leon', 500);
    broadcastState();
    return;
  }

  if (action === 'sim_last_10') {
    roundStatus = 'playing';
    roundTimeLeft = 10;
    lastFrenzyAnnounced = false;
    emitFx('frenzy_start', {});
    broadcastState();
    return;
  }

  if (action === 'sim_ai_chat') {
    const u = pickSimUser();
    const prompts = [
      'Hola como se juega',
      'Quien gana y cuantos puntos tengo',
      'Soy el mejor nadie me tumba',
      'Te sigo, buen live!',
    ];
    handleChatEvent(u.id, u.name, '', pickRandom(prompts));
    broadcastState();
    return;
  }

  if (action === 'sim_member') {
    const u = pickSimUser();
    lastMemberWelcomeAt = 0;
    handleMemberEvent(u.id, u.name, '');
    return;
  }

  if (action === 'sim_vip') {
    const u = pickSimUser();
    handleConfirmedGift(u.id, u.name, '', 'Corona VIP', 25);
    setTimeout(() => {
      handleChatEvent(u.id, u.name, '', 'Saludos a toda la arena, vamos por la victoria!');
      broadcastState();
    }, 600);
    broadcastState();
    return;
  }

  if (action === 'sim_hype_100') {
    const goal = Math.max(20, Number(db.settings.hypeGoalCoins) || 300);
    addHypeCoins(goal);
    broadcastState();
    return;
  }

  if (action === 'sim_lava_wave') {
    if (game !== 'elevator') {
      db.settings.activeGame = 'elevator';
      resetGameBoard('elevator', false);
      SIM_USERS.slice(0, 8).forEach((u) => handleChatEvent(u.id, u.name, '', '1'));
    }
    triggerElevatorLavaWave();
    return;
  }

  if (action === 'sim_combo_streak') {
    const u = pickSimUser();
    let step = 1;
    const iv = setInterval(() => {
      if (step < 5) {
        emitFx('combo_progress', { uniqueId: u.id, nickname: u.name, giftName: 'Rosa', repeatCount: step });
        addAdminLog('combo', `@${u.id}`, `Combo en curso: Rosa x${step} (ignorado hasta repeatEnd)`);
        step += 1;
      } else {
        clearInterval(iv);
        handleConfirmedGift(u.id, u.name, '', 'Rosa x5 (Cierre)', 5);
        broadcastState();
      }
    }, 500);
  }
}

// ============================================================================
// Bucle Principal del Servidor (1 tick / segundo) + Director AFK
// ============================================================================

const gameTickInterval = setInterval(() => {
  // Auto nueva ronda + Director Automatico AFK (cambia de juego cada 2 rondas)
  if (roundStatus === 'ended' && autoNewRoundAt > 0 && Date.now() >= autoNewRoundAt) {
    autoNewRoundAt = 0;
    if (db.settings.afkAutoRotate && db.roundsCompletedInGame >= 2) {
      db.roundsCompletedInGame = 0;
      const curIdx = GAME_ORDER.indexOf(db.settings.activeGame);
      const nextGame = GAME_ORDER[(curIdx + 1) % GAME_ORDER.length];
      db.settings.activeGame = nextGame;
      resetGameBoard(nextGame, true);
      addAdminLog('system', 'Director AFK', `Rotacion automatica a ${GAME_NAMES[nextGame]} (Ronda #${db.roundNumber}).`);
      emitFx('game_switch', { game: nextGame });
      aiSpeak(`Cambio de arena automatico. Ahora jugamos ${GAME_NAMES[nextGame]}.`, { priority: 1, mood: 'hype' });
    } else {
      resetGameBoard(db.settings.activeGame, true);
      addAdminLog('system', 'Auto-Ronda', `Ronda #${db.roundNumber} iniciada.`);
      emitFx('new_round', { roundNumber: db.roundNumber, game: db.settings.activeGame });
    }
    saveDatabaseNow();
    return;
  }

  if (roundStatus !== 'playing') return;

  const mult = getActiveMultiplier();

  // Hora Loca automatica
  if (db.settings.frenzyEnabled && roundTimeLeft <= db.settings.frenzyThresholdSeconds && roundTimeLeft > 0 && !lastFrenzyAnnounced) {
    lastFrenzyAnnounced = true;
    emitFx('frenzy_start', {});
    addAdminLog('alert', 'Sistema', `Hora Loca x2 activada (${db.settings.frenzyThresholdSeconds}s finales).`);
    aiSpeak('Hora loca activada. Puntos y ataques multiplicados en el cierre de ronda.', { priority: 1, mood: 'hype' });
  }

  // Torre: el Rey suma +10 pts/s (+20 Hora Loca, +30 Tormenta Dorada)
  if (db.settings.activeGame === 'tower' && towerKingId) {
    const king = towerPlayers.get(towerKingId);
    if (king) king.score += 10 * mult;
  }

  // Elevador Mortal: ola de fuego cada N segundos
  if (db.settings.activeGame === 'elevator') {
    elevatorWaveTimer -= 1;
    if (elevatorWaveTimer <= 0) {
      triggerElevatorLavaWave();
    }
  }

  // Animacion de IA en silencio
  maybeRunIdleAiChatter();

  roundTimeLeft -= 1;
  if (roundTimeLeft <= 0) {
    roundTimeLeft = 0;
    closeActiveRound();
  } else {
    broadcastState();
  }
}, 1000);

// ============================================================================
// Autenticacion Privada por PIN y Rutas HTTP Express
// ============================================================================

function verifyPinTimingSafe(candidate) {
  const hash = crypto.createHash('sha256').update(String(candidate || '').trim()).digest();
  return crypto.timingSafeEqual(hash, ADMIN_PIN_HASH);
}

function getBearerToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return '';
}

function isTokenValid(token) {
  if (!token) return false;
  const session = adminSessions.get(token);
  if (!session) return false;
  if (Date.now() > session.expiresAt) {
    adminSessions.delete(token);
    return false;
  }
  return true;
}

function requireAdminAuth(req, res, next) {
  if (!isTokenValid(getBearerToken(req))) {
    res.status(401).json({ ok: false, error: 'PIN requerido para acceder.' });
    return;
  }
  next();
}

function generateCashCloseReport() {
  const lines = [
    '====================================================',
    '  ARENA LIVE PRO V4: HYPER EDITION - CIERRE DIARIO  ',
    '====================================================',
    `Fecha: ${db.statsDate}`,
    `Generado: ${new Date().toLocaleString('es-CO')}`,
    `Rondas completadas hoy: ${db.finance.totalRoundsToday}`,
    '',
    '--- RESUMEN FINANCIERO PRIVADO (COP) ---',
    `Diamantes confirmados hoy: ${db.finance.diamondsToday.toLocaleString('es-CO')}`,
    `Tasa neta por diamante: ${formatCop(db.settings.copPerDiamond)}`,
    `Ganancia Bruta: ${formatCop(db.finance.grossCopToday)}`,
    `% Pozo de Premios: ${db.settings.prizePoolPercent}%`,
    `Pozo de Ronda Actual: ${formatCop(db.finance.roundPoolCop)}`,
    `Fondo de Fidelizacion: ${formatCop(db.finance.loyaltyPoolCop)}`,
    `Ganancia Neta Libre Creador: ${formatCop(db.finance.creatorNetCopToday)}`,
    '',
    '--- TOP 5 MAS ACTIVOS ---',
  ];

  const top5 = getTopLoyalty(5);
  if (top5.length === 0) lines.push('(Sin actividad)');
  top5.forEach((u) => {
    lines.push(`#${u.rank} @${u.uniqueId} (${u.nickname}) - ${u.points} pts - ${u.crowns} coronas`);
  });

  lines.push('', '--- HISTORIAL DE GANADORES VERIFICADOS ---');
  if (db.winnersHistory.length === 0) lines.push('(Sin ganadores)');
  db.winnersHistory.forEach((w) => {
    lines.push(
      `R#${w.roundNumber} | ${w.game.toUpperCase()} | @${w.uniqueId} (${w.nickname}) | ${formatCop(w.rewardCop)} | ${w.delivered ? 'ENTREGADO' : 'PENDIENTE'}`
    );
  });
  return lines.join('\n');
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));
app.use(cors({ origin: true, credentials: true }));

// Archivos estaticos exactos para Render.com y local
app.use(express.static(PUBLIC_DIR));

// Rutas explicitas obligatorias
app.get('/', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'stream.html'));
});
app.get('/stream', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'stream.html'));
});
app.get('/admin', (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

// API publica blindada (cero dinero ni comisiones)
app.get('/api/public/state', (req, res) => {
  res.json(buildPublicState());
});

// Login privado por PIN con rate limiting
app.post('/api/admin/login', (req, res) => {
  const ip = req.ip || 'local';
  const now = Date.now();
  const attempt = loginAttempts.get(ip);
  if (attempt && now < attempt.resetAt && attempt.count >= 10) {
    res.status(429).json({ ok: false, error: 'Demasiados intentos. Espera unos minutos.' });
    return;
  }

  const pin = String((req.body && req.body.pin) || '');
  if (!verifyPinTimingSafe(pin)) {
    const nextCount = attempt && now < attempt.resetAt ? attempt.count + 1 : 1;
    loginAttempts.set(ip, { count: nextCount, resetAt: now + 5 * 60 * 1000 });
    res.status(401).json({ ok: false, error: 'PIN incorrecto.' });
    return;
  }

  loginAttempts.delete(ip);
  const token = crypto.randomBytes(32).toString('hex');
  adminSessions.set(token, { expiresAt: now + SESSION_TTL_MS });
  res.json({ ok: true, token, state: buildAdminState() });
});

app.post('/api/admin/logout', requireAdminAuth, (req, res) => {
  adminSessions.delete(getBearerToken(req));
  res.json({ ok: true });
});

app.get('/api/admin/state', requireAdminAuth, (req, res) => {
  res.json({ ok: true, state: buildAdminState() });
});

app.get('/api/admin/report', requireAdminAuth, (req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="cierre-arena-v4-${db.statsDate}.txt"`);
  res.send(generateCashCloseReport());
});

app.get('/api/admin/backup', requireAdminAuth, (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="backup-arena-v4-${db.statsDate}.json"`);
  res.send(JSON.stringify(db, null, 2));
});

app.post('/api/admin/tiktok/connect', requireAdminAuth, async (req, res) => {
  const result = await connectTikTok(String((req.body && req.body.username) || ''));
  res.json(Object.assign({}, result, { state: buildAdminState() }));
});

app.post('/api/admin/tiktok/disconnect', requireAdminAuth, async (req, res) => {
  await disconnectTikTok();
  res.json({ ok: true, state: buildAdminState() });
});

app.post('/api/admin/winner/deliver', requireAdminAuth, (req, res) => {
  const winnerId = String((req.body && req.body.id) || '');
  const record = db.winnersHistory.find((w) => w.id === winnerId);
  if (!record) {
    res.status(404).json({ ok: false, error: 'Registro no encontrado.' });
    return;
  }
  record.delivered = !record.delivered;
  saveDatabaseNow();
  broadcastState();
  res.json({ ok: true, state: buildAdminState() });
});

// ============================================================================
// Socket.io
// ============================================================================

const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: { origin: true, credentials: true },
  transports: ['websocket', 'polling'],
});

io.on('connection', (socket) => {
  socket.join('public');
  socket.emit('state:update', buildPublicState());

  socket.on('admin:auth', (payload, ack) => {
    const token = String((payload && payload.token) || '');
    if (!isTokenValid(token)) {
      if (typeof ack === 'function') ack({ ok: false, error: 'Sesion no valida.' });
      return;
    }
    socket.data.isAdmin = true;
    socket.join('admin');
    const st = buildAdminState();
    socket.emit('admin:state', st);
    if (typeof ack === 'function') ack({ ok: true, state: st });
  });

  socket.on('admin:action', (payload, ack) => {
    if (!socket.data.isAdmin) {
      if (typeof ack === 'function') ack({ ok: false, error: 'No autorizado.' });
      return;
    }
    const action = String((payload && payload.action) || '');
    const data = (payload && payload.data) || {};

    try {
      switch (action) {
        case 'switch_game': {
          const g = String(data.game || '');
          if (GAME_ORDER.includes(g)) {
            db.settings.activeGame = g;
            db.roundsCompletedInGame = 0;
            resetGameBoard(g, false);
            addAdminLog('system', 'Admin', `Juego cambiado a ${GAME_NAMES[g]}`);
            emitFx('game_switch', { game: g });
            aiSpeak(`Nuevo desafio activo: ${GAME_NAMES[g]}. Escribe 1 o yo para entrar.`, { priority: 1, mood: 'hype' });
          }
          break;
        }
        case 'pause_toggle':
          roundStatus = roundStatus === 'playing' ? 'paused' : 'playing';
          addAdminLog('system', 'Admin', roundStatus === 'paused' ? 'Reloj pausado.' : 'Reloj reanudado.');
          broadcastState();
          break;
        case 'add_time_60':
          roundTimeLeft += 60;
          if (roundStatus === 'paused') roundStatus = 'playing';
          addAdminLog('system', 'Admin', '+60 segundos anadidos.');
          broadcastState();
          break;
        case 'close_round':
          closeActiveRound('Cierre manual por direccion');
          break;
        case 'new_round':
          resetGameBoard(db.settings.activeGame, true);
          emitFx('new_round', { roundNumber: db.roundNumber, game: db.settings.activeGame });
          aiSpeak(`Ronda numero ${db.roundNumber} iniciada en ${GAME_NAMES[db.settings.activeGame]}.`, { priority: 1, mood: 'hype' });
          saveDatabaseNow();
          break;
        case 'proclaim_loyalty': {
          const top3 = getTopLoyalty(3);
          if (top3.length === 0) {
            if (typeof ack === 'function') ack({ ok: false, error: 'Aun no hay participantes.' });
            return;
          }
          loyaltyPodiumOverlay = { entries: top3, expiresAt: Date.now() + 20000 };
          emitFx('loyalty_podium', { entries: top3 });
          aiSpeak(`Podio de gloria para los mas activos. Primer lugar ${top3[0].nickname}.`, { priority: 1, mood: 'celebrate' });
          broadcastState();
          break;
        }
        case 'send_announcement': {
          const msg = cleanText(data.message, 120);
          if (msg) {
            addAdminLog('alert', 'Anuncio', msg);
            aiSpeak(msg, { priority: 1, mood: 'hype' });
            emitFx('admin_announcement', { message: msg });
          }
          break;
        }
        case 'trigger_hype': {
          const stormSec = clamp(Number(db.settings.hypeStormSeconds) || 90, 20, 240);
          hypeCoins = 0;
          goldenStormUntil = Date.now() + stormSec * 1000;
          emitFx('golden_storm', { durationSec: stormSec, multiplier: 3 });
          aiSpeak(`Tormenta dorada activada manualmente. Triple poder durante ${stormSec} segundos.`, { priority: 1, mood: 'celebrate' });
          broadcastState();
          break;
        }
        case 'update_settings': {
          const numLimits = {
            copPerDiamond: [1, 5000],
            prizePoolPercent: [0, 100],
            loyaltyReservePercent: [0, 40],
            roundDurationSeconds: [60, 1800],
            frenzyThresholdSeconds: [15, 180],
            hypeGoalCoins: [20, 5000],
            hypeStormSeconds: [20, 240],
            vipMinCoins: [5, 500],
            loyaltyChatPoints: [0, 50],
            loyaltyLikePointsPer10: [0, 50],
            loyaltyGiftPointsPerCoin: [0, 200],
            towerLikeThreshold: [5, 200],
            towerShieldSeconds: [5, 90],
            towerMaxLikeFloor: [2, 9],
            tugCoinForce: [5, 500],
            tugLikeForce: [1, 20],
            suddenDeathSeconds: [10, 120],
            vaultInitialHp: [100, 50000],
            vaultMinDrillCoins: [10, 500],
            vaultDrillCritMultiplier: [1, 4],
            elevatorWaveSeconds: [10, 90],
            spaceFinishKm: [200, 10000],
            spaceLikeKm: [1, 20],
            spaceCoinKm: [5, 250],
            roundWinnerDurationSec: [6, 30],
          };
          Object.keys(numLimits).forEach((k) => {
            if (data[k] !== undefined && Number.isFinite(Number(data[k]))) {
              const [min, max] = numLimits[k];
              db.settings[k] = clamp(Number(data[k]), min, max);
            }
          });
          if (data.vaultInitialHp !== undefined && db.settings.activeGame === 'vault' && vaultCurrentHp > db.settings.vaultInitialHp) {
            vaultCurrentHp = db.settings.vaultInitialHp;
          }
          const boolKeys = [
            'loyaltyReserveEnabled', 'afkAutoRotate', 'autoNewRoundEnabled',
            'frenzyEnabled', 'aiHostEnabled', 'aiIdleChatterEnabled',
            'streamAnnouncementsEnabled', 'loyaltyPointsEnabled',
            'loyaltyChatBonusEnabled', 'loyaltyLikeBonusEnabled',
            'loyaltyGiftBonusEnabled', 'shieldEnabled', 'missileKnockbackEnabled',
            'likesClimbEnabled', 'suddenDeathEnabled', 'vaultDrillFreezeEnabled',
          ];
          boolKeys.forEach((k) => {
            if (typeof data[k] === 'boolean') db.settings[k] = data[k];
          });
          if ([1, 2, 3].includes(Number(data.manualMultiplier))) {
            const prev = db.settings.manualMultiplier;
            db.settings.manualMultiplier = Number(data.manualMultiplier);
            if (prev !== db.settings.manualMultiplier) {
              emitFx('multiplier_change', { multiplier: db.settings.manualMultiplier });
            }
          }
          if (typeof data.tugTeamRedName === 'string' && data.tugTeamRedName.trim()) {
            db.settings.tugTeamRedName = cleanText(data.tugTeamRedName, 18);
          }
          if (typeof data.tugTeamBlueName === 'string' && data.tugTeamBlueName.trim()) {
            db.settings.tugTeamBlueName = cleanText(data.tugTeamBlueName, 18);
          }
          if (typeof data.tickerMessage === 'string') {
            db.settings.tickerMessage = String(data.tickerMessage).replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ').trim().slice(0, 110);
          }
          saveDatabaseNow();
          addAdminLog('system', 'Admin', 'Ajustes actualizados en vivo.');
          broadcastState();
          break;
        }
        case 'inject_pool_bonus': {
          const amount = clamp(Math.round(Number(data.amountCop) || 0), -500000, 1000000);
          db.finance.roundPoolCop = Math.max(0, db.finance.roundPoolCop + amount);
          saveDatabaseNow();
          addAdminLog('alert', 'Bono Interno', `Pozo ajustado en ${amount > 0 ? '+' : ''}${formatCop(amount)}`);
          broadcastState();
          break;
        }
        case 'player_mod': {
          const uid = cleanUniqueId(data.uniqueId);
          const op = String(data.op || '');
          const g = db.settings.activeGame;
          if (g === 'tower' && towerPlayers.has(uid)) {
            const p = towerPlayers.get(uid);
            if (op === 'boost') {
              p.floor = Math.min(10, p.floor + 1);
              p.score += 50;
            } else if (op === 'strip_shield') {
              p.shieldUntil = 0;
            } else if (op === 'kick') {
              towerPlayers.delete(uid);
              if (towerKingId === uid) towerKingId = null;
            }
          } else if (g === 'tug' && op === 'kick') {
            tugPlayers.delete(uid);
          } else if (g === 'vault' && op === 'kick') {
            vaultAttackers.delete(uid);
          } else if (g === 'elevator' && elevatorPlayers.has(uid)) {
            const p = elevatorPlayers.get(uid);
            if (op === 'revive') { p.alive = true; p.shield = true; }
            else if (op === 'kick') elevatorPlayers.delete(uid);
          } else if (g === 'space' && op === 'kick') {
            spacePlayers.delete(uid);
          }
          broadcastState();
          break;
        }
        case 'reset_day_finance':
          db.statsDate = todayIso();
          db.finance = {
            diamondsToday: 0,
            diamondsRound: 0,
            grossCopToday: 0,
            roundPoolCop: 0,
            loyaltyPoolCop: 0,
            creatorNetCopToday: 0,
            totalRoundsToday: 0,
          };
          saveDatabaseNow();
          broadcastState();
          break;
        case 'reset_loyalty':
          db.loyaltyUsers = {};
          saveDatabaseNow();
          broadcastState();
          break;
        case 'sim_join_10':
        case 'sim_likes':
        case 'sim_rose':
        case 'sim_shield':
        case 'sim_missile':
        case 'sim_last_10':
        case 'sim_ai_chat':
        case 'sim_member':
        case 'sim_vip':
        case 'sim_hype_100':
        case 'sim_lava_wave':
        case 'sim_combo_streak':
          runSimulatorAction(action);
          break;
        default:
          if (typeof ack === 'function') ack({ ok: false, error: 'Accion desconocida.' });
          return;
      }
      if (typeof ack === 'function') ack({ ok: true });
    } catch (err) {
      if (typeof ack === 'function') ack({ ok: false, error: err && err.message ? err.message : 'Error interno.' });
    }
  });
});

// ============================================================================
// Arranque Seguro en Render.com y Local
// ============================================================================

server.listen(PORT, '0.0.0.0', () => {
  console.log('====================================================');
  console.log(`ARENA LIVE PRO V4: HYPER EDITION activo en puerto ${PORT}`);
  console.log(`  Stream 9:16: http://localhost:${PORT}/stream`);
  console.log(`  Admin (PIN): http://localhost:${PORT}/admin`);
  console.log('====================================================');
});

function gracefulShutdown() {
  clearInterval(autoSaveInterval);
  clearInterval(gameTickInterval);
  saveDatabaseNow();
  process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
process.on('uncaughtException', (err) => {
  console.error('[Guardia] uncaughtException capturada:', err && err.message ? err.message : err);
});
process.on('unhandledRejection', (err) => {
  console.error('[Guardia] unhandledRejection capturada:', err && err.message ? err.message : err);
});

module.exports = { app, server, io };
