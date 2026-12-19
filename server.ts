import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import cors from 'cors';
import express, { type Request, type Response, type NextFunction } from 'express';
import { Server as SocketIOServer } from 'socket.io';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';
import { createServer as createViteServer } from 'vite';

// ============================================================================
// ARENA LIVE PRO — Servidor Autoritativo en Tiempo Real
// Express + Socket.io + TikTok LIVE Connector v2 + Persistencia JSON atómica
// ============================================================================

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PORT = Number(process.env.PORT || 3000);
const DB_PATH = path.resolve(__dirname, 'database.json');
const DB_TMP_PATH = path.resolve(__dirname, 'database.json.tmp');
const PUBLIC_DIR = path.resolve(__dirname, 'public');
const DIST_DIR = path.resolve(__dirname, 'dist');
const isProd = process.env.NODE_ENV === 'production';

// PIN privado configurable por variable de entorno (por defecto 2026).
const ADMIN_PIN = String(process.env.ADMIN_PIN || '2026').trim();
const ADMIN_PIN_HASH = crypto.createHash('sha256').update(ADMIN_PIN).digest();
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

// Sesiones en memoria (nunca se guardan tokens en texto plano en disco)
const adminSessions = new Map<string, { expiresAt: number }>();
const loginAttempts = new Map<string, { count: number; resetAt: number }>();

// Deduplicación anti-fraude de regalos y cooldown de chat
const seenGiftKeys = new Set<string>();
const MAX_SEEN_GIFTS = 5000;
const chatCooldowns = new Map<string, number>();

type GameId = 'tower' | 'tug' | 'vault';
type RoundStatus = 'idle' | 'playing' | 'paused' | 'ended';

interface LoyaltyUser {
  uniqueId: string;
  nickname: string;
  avatarUrl: string;
  color: string;
  points: number;
  likesRemainder: number;
  totalLikes: number;
  totalCoins: number;
  totalMessages: number;
  lastActiveAt: number;
}

interface WinnerRecord {
  id: string;
  uniqueId: string;
  nickname: string;
  avatarUrl: string;
  game: GameId;
  roundNumber: number;
  rewardCop: number;
  reason: string;
  timestamp: string;
  delivered: boolean;
}

interface AdminEventLog {
  id: string;
  time: string;
  type: 'join' | 'like' | 'gift' | 'combo' | 'system' | 'win' | 'alert';
  user: string;
  text: string;
  coins?: number;
}

interface TowerPlayer {
  uniqueId: string;
  nickname: string;
  avatarUrl: string;
  color: string;
  floor: number;
  likesBuffer: number;
  score: number;
  coinsSpent: number;
  shieldUntil: number;
  joinedAt: number;
  lastActiveAt: number;
}

interface TugPlayer {
  uniqueId: string;
  nickname: string;
  avatarUrl: string;
  color: string;
  team: 'red' | 'blue';
  contribution: number;
  coinsSpent: number;
  lastActiveAt: number;
}

interface VaultAttacker {
  uniqueId: string;
  nickname: string;
  avatarUrl: string;
  color: string;
  damage: number;
  coinsSpent: number;
  lastActiveAt: number;
}

interface DatabaseSchema {
  statsDate: string;
  roundNumber: number;
  finance: {
    diamondsToday: number;
    diamondsRound: number;
    grossCopToday: number;
    roundPoolCop: number;
    loyaltyPoolCop: number;
    creatorNetCopToday: number;
    totalRoundsToday: number;
  };
  settings: {
    copPerDiamond: number;
    prizePoolPercent: number;
    loyaltyReserveEnabled: boolean;
    loyaltyReservePercent: number;
    roundDurationSeconds: number;
    towerLikeThreshold: number;
    towerShieldSeconds: number;
    tugTeamRedName: string;
    tugTeamBlueName: string;
    tugCoinForce: number;
    tugLikeForce: number;
    vaultInitialHp: number;
    activeGame: GameId;
    // Nuevos interruptores y ajustes de bonos / mecánicas en vivo
    frenzyEnabled: boolean;
    frenzyThresholdSeconds: number;
    manualMultiplier: 1 | 2 | 3;
    loyaltyPointsEnabled: boolean;
    loyaltyChatBonusEnabled: boolean;
    loyaltyChatPoints: number;
    loyaltyLikeBonusEnabled: boolean;
    loyaltyLikePointsPer10: number;
    loyaltyGiftBonusEnabled: boolean;
    loyaltyGiftPointsPerCoin: number;
    shieldEnabled: boolean;
    missileKnockbackEnabled: boolean;
    likesClimbEnabled: boolean;
    towerMaxLikeFloor: number;
    towerJoinBonusFloors: number;
    suddenDeathEnabled: boolean;
    suddenDeathSeconds: number;
    vaultDrillFreezeEnabled: boolean;
    vaultDrillCritMultiplier: number;
    vaultMinDrillCoins: number;
    autoNewRoundEnabled: boolean;
    streamAnnouncementsEnabled: boolean;
    roundWinnerDurationSec: number;
    tickerMessage: string;
  };
  winnersHistory: WinnerRecord[];
  loyaltyUsers: Record<string, LoyaltyUser>;
}

const AVATAR_PALETTE = [
  '#E11D48', '#2563EB', '#D97706', '#059669', '#7C3AED',
  '#DC2626', '#0284C7', '#CA8A04', '#0D9488', '#EA580C',
  '#4F46E5', '#BE123C',
];

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function cleanText(input: unknown, maxLen = 32): string {
  const s = String(input ?? '').replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ').trim();
  return s.slice(0, maxLen) || 'Jugador';
}

function cleanUniqueId(input: unknown): string {
  const raw = String(input ?? '').replace(/^@+/, '').replace(/[^a-zA-Z0-9._-]/g, '').toLowerCase();
  return raw.slice(0, 36) || `user_${crypto.randomBytes(3).toString('hex')}`;
}

function cleanAvatarUrl(input: unknown): string {
  const s = String(input ?? '').trim();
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

function colorForUser(uniqueId: string): string {
  let hash = 0;
  for (let i = 0; i < uniqueId.length; i++) {
    hash = ((hash << 5) - hash + uniqueId.charCodeAt(i)) | 0;
  }
  return AVATAR_PALETTE[Math.abs(hash) % AVATAR_PALETTE.length];
}

function formatCop(amount: number): string {
  return `$${Math.round(amount).toLocaleString('es-CO')} COP`;
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

function defaultDb(): DatabaseSchema {
  return {
    statsDate: todayIso(),
    roundNumber: 1,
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
      roundDurationSeconds: 180,
      towerLikeThreshold: 25,
      towerShieldSeconds: 20,
      tugTeamRedName: 'Colombia',
      tugTeamBlueName: 'México',
      tugCoinForce: 50,
      tugLikeForce: 1,
      vaultInitialHp: 1000,
      activeGame: 'tower',
      frenzyEnabled: true,
      frenzyThresholdSeconds: 60,
      manualMultiplier: 1,
      loyaltyPointsEnabled: true,
      loyaltyChatBonusEnabled: true,
      loyaltyChatPoints: 2,
      loyaltyLikeBonusEnabled: true,
      loyaltyLikePointsPer10: 3,
      loyaltyGiftBonusEnabled: true,
      loyaltyGiftPointsPerCoin: 15,
      shieldEnabled: true,
      missileKnockbackEnabled: true,
      likesClimbEnabled: true,
      towerMaxLikeFloor: 5,
      towerJoinBonusFloors: 0,
      suddenDeathEnabled: true,
      suddenDeathSeconds: 30,
      vaultDrillFreezeEnabled: true,
      vaultDrillCritMultiplier: 2,
      vaultMinDrillCoins: 50,
      autoNewRoundEnabled: false,
      streamAnnouncementsEnabled: true,
      roundWinnerDurationSec: 14,
      tickerMessage: '',
    },
    winnersHistory: [],
    loyaltyUsers: {},
  };
}

function loadDatabase(): DatabaseSchema {
  const base = defaultDb();
  try {
    if (!fs.existsSync(DB_PATH)) {
      return base;
    }
    const raw = fs.readFileSync(DB_PATH, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DatabaseSchema>;
    return {
      statsDate: typeof parsed.statsDate === 'string' ? parsed.statsDate : base.statsDate,
      roundNumber: Number.isFinite(parsed.roundNumber) ? Number(parsed.roundNumber) : 1,
      finance: { ...base.finance, ...(parsed.finance || {}) },
      settings: { ...base.settings, ...(parsed.settings || {}) },
      winnersHistory: Array.isArray(parsed.winnersHistory) ? parsed.winnersHistory.slice(0, 200) : [],
      loyaltyUsers: parsed.loyaltyUsers && typeof parsed.loyaltyUsers === 'object' ? parsed.loyaltyUsers : {},
    };
  } catch (err) {
    console.error('[DB] Error leyendo database.json, iniciando con estado limpio:', (err as Error).message);
    return base;
  }
}

let db: DatabaseSchema = loadDatabase();
let dbDirty = false;

function saveDatabaseNow(): void {
  try {
    fs.writeFileSync(DB_TMP_PATH, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(DB_TMP_PATH, DB_PATH);
    dbDirty = false;
  } catch (err) {
    console.error('[DB] Error guardando database.json:', (err as Error).message);
  }
}

function markDirty(): void {
  dbDirty = true;
}

// Guardado automático cada 10 segundos para nunca perder datos ante caídas
const autoSaveInterval = setInterval(() => {
  if (dbDirty) {
    saveDatabaseNow();
  }
}, 10_000);

// ============================================================================
// Estado en Vivo del Motor de Juegos
// ============================================================================

let roundStatus: RoundStatus = 'playing';
let roundTimeLeft = db.settings.roundDurationSeconds;
let lastFrenzyAnnounced = false;
let roundWinnerOverlay: {
  uniqueId: string;
  nickname: string;
  avatarUrl: string;
  color: string;
  game: GameId;
  roundNumber: number;
  rewardCop: number;
  reason: string;
  expiresAt: number;
} | null = null;

let loyaltyPodiumOverlay: {
  entries: Array<{
    rank: number;
    uniqueId: string;
    nickname: string;
    avatarUrl: string;
    color: string;
    points: number;
  }>;
  expiresAt: number;
} | null = null;

const recentEvents: AdminEventLog[] = [];

// Estado Juego 1: La Torre del Rey
const towerPlayers = new Map<string, TowerPlayer>();
let towerKingId: string | null = null;

// Estado Juego 2: Guerra de Imperios
const tugPlayers = new Map<string, TugPlayer>();
let tugPosition = 0; // -100 (Azul domina totalmente) a +100 (Rojo domina totalmente)
let tugRedScore = 0;
let tugBlueScore = 0;
let tugSuddenDeath = false;

// Estado Juego 3: La Bóveda de Cristal
const vaultAttackers = new Map<string, VaultAttacker>();
let vaultCurrentHp = db.settings.vaultInitialHp;
let vaultFrozenUntil = 0;
let vaultFrozenBy: { uniqueId: string; nickname: string } | null = null;
let vaultLastHitBy: { uniqueId: string; nickname: string; avatarUrl: string; damage: number } | null = null;

// Estado conexión TikTok LIVE
let tiktokClient: TikTokLiveConnection | null = null;
let tiktokConnected = false;
let tiktokConnecting = false;
let tiktokUsername = '';
let tiktokLastError = '';

function addAdminLog(
  type: AdminEventLog['type'],
  user: string,
  text: string,
  coins?: number
): void {
  const entry: AdminEventLog = {
    id: crypto.randomBytes(4).toString('hex'),
    time: new Date().toLocaleTimeString('es-CO', { hour12: false }),
    type,
    user: cleanText(user, 28),
    text: cleanText(text, 140),
    coins,
  };
  recentEvents.unshift(entry);
  if (recentEvents.length > 45) recentEvents.length = 45;
  io.to('admin').emit('admin:event', entry);
}

let autoNewRoundAt = 0;

function isFrenzy(): boolean {
  return (
    Boolean(db.settings.frenzyEnabled) &&
    roundStatus === 'playing' &&
    roundTimeLeft <= db.settings.frenzyThresholdSeconds &&
    roundTimeLeft > 0
  );
}

function getActiveMultiplier(): number {
  const manual = Number(db.settings.manualMultiplier) || 1;
  const frenzyMult = isFrenzy() ? 2 : 1;
  return Math.max(manual, frenzyMult);
}

function getActiveRoundPlayersAdmin() {
  const game = db.settings.activeGame;
  const now = Date.now();
  if (game === 'tower') {
    return Array.from(towerPlayers.values())
      .sort((a, b) => {
        if (a.uniqueId === towerKingId) return -1;
        if (b.uniqueId === towerKingId) return 1;
        return b.floor - a.floor || b.score - a.score;
      })
      .slice(0, 60)
      .map((p) => ({
        uniqueId: p.uniqueId,
        nickname: p.nickname,
        game: 'tower' as GameId,
        detail: `Piso ${p.floor}${p.uniqueId === towerKingId ? ' · REY' : ''}${p.shieldUntil > now ? ' · Escudo' : ''}`,
        score: Math.round(p.score),
        coinsSpent: p.coinsSpent,
        hasShield: p.shieldUntil > now,
      }));
  }
  if (game === 'tug') {
    return Array.from(tugPlayers.values())
      .sort((a, b) => b.coinsSpent - a.coinsSpent || b.contribution - a.contribution)
      .slice(0, 60)
      .map((p) => ({
        uniqueId: p.uniqueId,
        nickname: p.nickname,
        game: 'tug' as GameId,
        detail: p.team === 'red' ? db.settings.tugTeamRedName : db.settings.tugTeamBlueName,
        score: Math.round(p.contribution),
        coinsSpent: p.coinsSpent,
        hasShield: false,
      }));
  }
  return Array.from(vaultAttackers.values())
    .sort((a, b) => b.damage - a.damage)
    .slice(0, 60)
    .map((a) => ({
      uniqueId: a.uniqueId,
      nickname: a.nickname,
      game: 'vault' as GameId,
      detail: `Daño -${Math.round(a.damage)}`,
      score: Math.round(a.damage),
      coinsSpent: a.coinsSpent,
      hasShield: false,
    }));
}

function getOrCreateLoyaltyUser(
  uniqueIdRaw: string,
  nicknameRaw?: string,
  avatarRaw?: string
): LoyaltyUser {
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
      lastActiveAt: Date.now(),
    };
    db.loyaltyUsers[uniqueId] = user;
  } else {
    if (nicknameRaw) user.nickname = cleanText(nicknameRaw, 24);
    const av = cleanAvatarUrl(avatarRaw);
    if (av) user.avatarUrl = av;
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
    }));
}

function getVaultLayer(currentHp: number, maxHp: number): { index: number; name: string; pct: number } {
  const pct = maxHp > 0 ? clamp((currentHp / maxHp) * 100, 0, 100) : 0;
  if (pct > 75) return { index: 4, name: 'Acero', pct };
  if (pct > 50) return { index: 3, name: 'Titanio', pct };
  if (pct > 25) return { index: 2, name: 'Láser', pct };
  return { index: 1, name: 'Cristal', pct };
}

function getTowerPublicPlayers() {
  // Prioriza al Rey y a los más activos/alto piso; máximo 60 visibles simultáneos
  return Array.from(towerPlayers.values())
    .sort((a, b) => {
      if (a.uniqueId === towerKingId) return -1;
      if (b.uniqueId === towerKingId) return 1;
      if (b.floor !== a.floor) return b.floor - a.floor;
      if (b.score !== a.score) return b.score - a.score;
      return b.lastActiveAt - a.lastActiveAt;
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
      shieldActive: p.shieldUntil > Date.now(),
      shieldRemaining: Math.max(0, Math.ceil((p.shieldUntil - Date.now()) / 1000)),
      isKing: p.uniqueId === towerKingId,
    }));
}

function getTugTeamMvp(team: 'red' | 'blue') {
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

function buildPublicState() {
  const now = Date.now();
  if (roundWinnerOverlay && now > roundWinnerOverlay.expiresAt) {
    roundWinnerOverlay = null;
  }
  if (loyaltyPodiumOverlay && now > loyaltyPodiumOverlay.expiresAt) {
    loyaltyPodiumOverlay = null;
  }

  const king = towerKingId ? towerPlayers.get(towerKingId) || null : null;
  const redCount = Array.from(tugPlayers.values()).filter((p) => p.team === 'red').length;
  const blueCount = Array.from(tugPlayers.values()).filter((p) => p.team === 'blue').length;

  // BLINDAJE DE PRIVACIDAD: Solo viaja el monto público de recompensa de la ronda.
  // Jamás se envían tasas de conversión, porcentajes del creador ni totales privados.
  return {
    serverTime: now,
    activeGame: db.settings.activeGame,
    roundNumber: db.roundNumber,
    roundStatus,
    timeLeft: Math.max(0, Math.ceil(roundTimeLeft)),
    duration: db.settings.roundDurationSeconds,
    isFrenzy: isFrenzy(),
    activeMultiplier: getActiveMultiplier(),
    manualMultiplier: db.settings.manualMultiplier,
    autoNewRoundIn: autoNewRoundAt > now ? Math.ceil((autoNewRoundAt - now) / 1000) : 0,
    tickerMessage: db.settings.tickerMessage || '',
    bonuses: {
      frenzyEnabled: db.settings.frenzyEnabled,
      frenzyThresholdSeconds: db.settings.frenzyThresholdSeconds,
      loyaltyPointsEnabled: db.settings.loyaltyPointsEnabled,
      shieldEnabled: db.settings.shieldEnabled,
      missileKnockbackEnabled: db.settings.missileKnockbackEnabled,
      likesClimbEnabled: db.settings.likesClimbEnabled,
      towerMaxLikeFloor: db.settings.towerMaxLikeFloor,
      suddenDeathEnabled: db.settings.suddenDeathEnabled,
      suddenDeathSeconds: db.settings.suddenDeathSeconds,
      vaultDrillFreezeEnabled: db.settings.vaultDrillFreezeEnabled,
      vaultDrillCritMultiplier: db.settings.vaultDrillCritMultiplier,
      vaultMinDrillCoins: db.settings.vaultMinDrillCoins,
      streamAnnouncementsEnabled: db.settings.streamAnnouncementsEnabled,
    },
    roundPoolCop: Math.round(db.finance.roundPoolCop),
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
        .map((p) => ({
          uniqueId: p.uniqueId,
          nickname: p.nickname,
          score: Math.round(p.score),
        })),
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
  };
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
    settings: { ...db.settings },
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

function broadcastState(): void {
  const pub = buildPublicState();
  io.to('public').emit('state:update', pub);
  io.to('admin').emit('admin:state', {
    ...buildAdminState(),
    publicState: pub,
  });
}

function emitFx(eventName: string, payload: Record<string, unknown>): void {
  io.to('public').emit('fx:event', { type: eventName, ...payload, ts: Date.now() });
  io.to('admin').emit('fx:event', { type: eventName, ...payload, ts: Date.now() });
}

// ============================================================================
// Lógica Financiera (Privada y Separada por Niveles)
// ============================================================================

function creditConfirmedDiamonds(coins: number): void {
  if (!Number.isFinite(coins) || coins <= 0) return;
  const grossCop = coins * db.settings.copPerDiamond;
  const prizePct = clamp(db.settings.prizePoolPercent, 0, 100) / 100;
  const loyaltyPct = db.settings.loyaltyReserveEnabled
    ? clamp(db.settings.loyaltyReservePercent, 0, 40) / 100
    : 0;

  // Asegurar que la suma no supere 100% del margen neto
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

// ============================================================================
// Motor de Juegos — Procesamiento Centralizado
// ============================================================================

function recordWinner(
  uniqueId: string,
  nickname: string,
  avatarUrl: string,
  color: string,
  game: GameId,
  reason: string
): void {
  const rewardCop = Math.round(db.finance.roundPoolCop);
  const record: WinnerRecord = {
    id: crypto.randomBytes(6).toString('hex'),
    uniqueId: cleanUniqueId(uniqueId),
    nickname: cleanText(nickname, 24),
    avatarUrl: cleanAvatarUrl(avatarUrl),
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

  const winDurationSec = clamp(Math.round(Number(db.settings.roundWinnerDurationSec) || 14), 6, 30);
  roundWinnerOverlay = {
    uniqueId: record.uniqueId,
    nickname: record.nickname,
    avatarUrl: record.avatarUrl,
    color,
    game,
    roundNumber: record.roundNumber,
    rewardCop,
    reason,
    expiresAt: Date.now() + winDurationSec * 1000,
  };

  autoNewRoundAt = db.settings.autoNewRoundEnabled
    ? Date.now() + (winDurationSec + 1) * 1000
    : 0;

  roundStatus = 'ended';
  addAdminLog('win', `@${record.uniqueId}`, `Ganó Ronda #${record.roundNumber} (${reason}) — ${formatCop(rewardCop)}`);
  emitFx('round_winner', {
    uniqueId: record.uniqueId,
    nickname: record.nickname,
    avatarUrl: record.avatarUrl,
    color,
    game,
    rewardCop,
    reason,
  });

  saveDatabaseNow();
  broadcastState();
}

function resetGameBoard(game: GameId, advanceRound = false): void {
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
  }
  markDirty();
  broadcastState();
}

function closeActiveRound(forceReason?: string): void {
  const game = db.settings.activeGame;

  if (game === 'tower') {
    const ranked = Array.from(towerPlayers.values()).sort(
      (a, b) => b.score - a.score || b.floor - a.floor || b.coinsSpent - a.coinsSpent
    );
    const winner = ranked[0];
    if (winner) {
      recordWinner(
        winner.uniqueId,
        winner.nickname,
        winner.avatarUrl,
        winner.color,
        'tower',
        forceReason || `Dominio de la Torre (${Math.round(winner.score)} pts)`
      );
    } else {
      roundStatus = 'ended';
      addAdminLog('system', 'Sistema', 'Ronda cerrada sin participantes en la Torre.');
      broadcastState();
    }
    return;
  }

  if (game === 'tug') {
    const diffPct = Math.abs(tugPosition);
    // Muerte súbita automática si está habilitada, diferencia < 5% y no se forzó el cierre
    if (db.settings.suddenDeathEnabled && !forceReason && diffPct < 5 && !tugSuddenDeath) {
      const extraSec = clamp(Math.round(Number(db.settings.suddenDeathSeconds) || 30), 10, 120);
      tugSuddenDeath = true;
      roundTimeLeft = extraSec;
      roundStatus = 'playing';
      addAdminLog('alert', 'Sistema', `¡Muerte Súbita! Diferencia menor al 5%. +${extraSec}s extra.`);
      emitFx('sudden_death', {
        message: `¡Muerte súbita! ${extraSec} segundos extra.`,
      });
      broadcastState();
      return;
    }

    const winningTeam: 'red' | 'blue' = tugPosition >= 0 ? 'red' : 'blue';
    const teamLabel = winningTeam === 'red' ? db.settings.tugTeamRedName : db.settings.tugTeamBlueName;
    const mvp = getTugTeamMvp(winningTeam);
    if (mvp) {
      recordWinner(
        mvp.uniqueId,
        mvp.nickname,
        mvp.avatarUrl,
        mvp.color,
        'tug',
        forceReason || `MVP de ${teamLabel}`
      );
    } else {
      roundStatus = 'ended';
      addAdminLog('system', 'Sistema', `Ronda cerrada sin MVP en ${teamLabel}.`);
      broadcastState();
    }
    return;
  }

  if (game === 'vault') {
    if (vaultLastHitBy) {
      const top = vaultAttackers.get(cleanUniqueId(vaultLastHitBy.uniqueId));
      recordWinner(
        vaultLastHitBy.uniqueId,
        vaultLastHitBy.nickname,
        vaultLastHitBy.avatarUrl,
        top?.color || colorForUser(vaultLastHitBy.uniqueId),
        'vault',
        forceReason || 'Mayor daño / golpe de cierre'
      );
    } else {
      roundStatus = 'ended';
      addAdminLog('system', 'Sistema', 'Ronda de Bóveda cerrada sin impactos.');
      broadcastState();
    }
  }
}

function handleChatEvent(uniqueIdRaw: string, nicknameRaw: string, avatarRaw: string, commentRaw: string): void {
  const uniqueId = cleanUniqueId(uniqueIdRaw);
  const nickname = cleanText(nicknameRaw || uniqueId, 24);
  const avatarUrl = cleanAvatarUrl(avatarRaw);
  const comment = cleanText(commentRaw, 120).toLowerCase();
  const now = Date.now();

  const loyal = getOrCreateLoyaltyUser(uniqueId, nickname, avatarUrl);
  loyal.totalMessages += 1;

  // Cooldown anti-spam de 5 segundos para puntos de fidelización por chat
  const lastChatPt = chatCooldowns.get(uniqueId) || 0;
  if (
    db.settings.loyaltyPointsEnabled &&
    db.settings.loyaltyChatBonusEnabled &&
    now - lastChatPt >= 5000
  ) {
    loyal.points += Math.max(0, Number(db.settings.loyaltyChatPoints) || 0);
    chatCooldowns.set(uniqueId, now);
    markDirty();
  }

  const game = db.settings.activeGame;

  if (game === 'tower') {
    if (['1', 'yo', 'entrar', 'in'].includes(comment)) {
      if (!towerPlayers.has(uniqueId)) {
        const startFloor = clamp(1 + Math.round(Number(db.settings.towerJoinBonusFloors) || 0), 1, 5);
        const player: TowerPlayer = {
          uniqueId,
          nickname,
          avatarUrl,
          color: loyal.color,
          floor: startFloor,
          likesBuffer: 0,
          score: 0,
          coinsSpent: 0,
          shieldUntil: 0,
          joinedAt: now,
          lastActiveAt: now,
        };
        towerPlayers.set(uniqueId, player);
        addAdminLog('join', `@${uniqueId}`, `Entró a la Torre (Piso ${startFloor})`);
        emitFx('join', {
          uniqueId,
          nickname,
          avatarUrl,
          color: loyal.color,
          floor: 1,
          game: 'tower',
        });
      }
    }
  } else if (game === 'tug') {
    const isRed = comment.includes('rojo') || comment.includes('red') || comment === db.settings.tugTeamRedName.toLowerCase();
    const isBlue = comment.includes('azul') || comment.includes('blue') || comment === db.settings.tugTeamBlueName.toLowerCase();
    if (isRed || isBlue) {
      const team: 'red' | 'blue' = isRed ? 'red' : 'blue';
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
        addAdminLog('join', `@${uniqueId}`, `Se unió a ${team === 'red' ? db.settings.tugTeamRedName : db.settings.tugTeamBlueName}`);
        emitFx('join', {
          uniqueId,
          nickname,
          avatarUrl,
          color: loyal.color,
          team,
          game: 'tug',
        });
      } else {
        existing.team = team;
        existing.lastActiveAt = now;
      }
    }
  }
}

function handleLikeEvent(uniqueIdRaw: string, nicknameRaw: string, avatarRaw: string, likeCountRaw: number): void {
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
      loyal.points += batches * Math.max(0, Number(db.settings.loyaltyLikePointsPer10) || 0);
      loyal.likesRemainder %= 10;
    }
  }
  markDirty();

  const game = db.settings.activeGame;

  if (game === 'tower') {
    if (!db.settings.likesClimbEnabled) return;
    let player = towerPlayers.get(uniqueId);
    if (!player) {
      const startFloor = clamp(1 + Math.round(Number(db.settings.towerJoinBonusFloors) || 0), 1, 5);
      player = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        floor: startFloor,
        likesBuffer: 0,
        score: 0,
        coinsSpent: 0,
        shieldUntil: 0,
        joinedAt: now,
        lastActiveAt: now,
      };
      towerPlayers.set(uniqueId, player);
    }
    player.lastActiveAt = now;
    player.likesBuffer += likeCount * mult;
    const threshold = Math.max(5, db.settings.towerLikeThreshold);
    const maxLikeFloor = clamp(Math.round(Number(db.settings.towerMaxLikeFloor) || 5), 2, 9);
    let climbed = 0;
    while (player.likesBuffer >= threshold) {
      player.likesBuffer -= threshold;
      if (player.floor < maxLikeFloor) {
        player.floor += 1;
        climbed += 1;
      }
    }
    if (climbed > 0) {
      emitFx('climb', {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        floor: player.floor,
        delta: climbed,
        source: 'likes',
      });
    }
  } else if (game === 'tug') {
    let player = tugPlayers.get(uniqueId);
    if (!player) {
      const redCount = Array.from(tugPlayers.values()).filter((p) => p.team === 'red').length;
      const blueCount = Array.from(tugPlayers.values()).filter((p) => p.team === 'blue').length;
      player = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        team: redCount <= blueCount ? 'red' : 'blue',
        contribution: 0,
        coinsSpent: 0,
        lastActiveAt: now,
      };
      tugPlayers.set(uniqueId, player);
    }
    const force = likeCount * db.settings.tugLikeForce * mult;
    player.contribution += force;
    player.lastActiveAt = now;
    if (player.team === 'red') {
      tugRedScore += force;
      tugPosition = clamp(tugPosition + force * 0.08, -100, 100);
    } else {
      tugBlueScore += force;
      tugPosition = clamp(tugPosition - force * 0.08, -100, 100);
    }
    emitFx('like_push', {
      uniqueId,
      team: player.team,
      force,
    });
  }
}

function handleConfirmedGift(
  uniqueIdRaw: string,
  nicknameRaw: string,
  avatarRaw: string,
  giftNameRaw: string,
  coinsRaw: number
): void {
  const coins = Math.max(1, Math.round(Number(coinsRaw) || 1));
  const uniqueId = cleanUniqueId(uniqueIdRaw);
  const nickname = cleanText(nicknameRaw || uniqueId, 24);
  const avatarUrl = cleanAvatarUrl(avatarRaw);
  const giftName = cleanText(giftNameRaw || 'Regalo', 28);
  const now = Date.now();
  const mult = getActiveMultiplier();

  // 1. Contabilidad privada exacta (solo regalos confirmados!)
  creditConfirmedDiamonds(coins);

  // 2. Fidelización configurable por moneda confirmada
  const loyal = getOrCreateLoyaltyUser(uniqueId, nickname, avatarUrl);
  if (db.settings.loyaltyPointsEnabled && db.settings.loyaltyGiftBonusEnabled) {
    loyal.points += coins * Math.max(0, Number(db.settings.loyaltyGiftPointsPerCoin) || 0);
  }
  loyal.totalCoins += coins;
  markDirty();

  // Alerta sonora para regalos grandes (>= 100 monedas) en admin.html
  if (coins >= 100) {
    io.to('admin').emit('admin:big_gift', {
      uniqueId,
      nickname,
      giftName,
      coins,
      time: new Date().toLocaleTimeString('es-CO', { hour12: false }),
    });
  }

  addAdminLog('gift', `@${uniqueId}`, `${giftName} (${coins} monedas)${mult > 1 ? ` [×${mult}]` : ''}`, coins);

  const game = db.settings.activeGame;

  if (game === 'tower') {
    let player = towerPlayers.get(uniqueId);
    if (!player) {
      player = {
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
      towerPlayers.set(uniqueId, player);
    }
    player.coinsSpent += coins;
    player.lastActiveAt = now;
    player.nickname = nickname;
    if (avatarUrl) player.avatarUrl = avatarUrl;

    if (coins >= 100) {
      // Misil teledirigido
      const prevKing = towerKingId ? towerPlayers.get(towerKingId) || null : null;
      let outcome: 'direct_take' | 'shield_break' | 'crowned_empty' = 'crowned_empty';

      if (prevKing && prevKing.uniqueId !== uniqueId) {
        if (prevKing.shieldUntil > now) {
          prevKing.shieldUntil = 0;
          prevKing.floor = 7;
          towerKingId = null;
          player.floor = Math.min(9, Math.max(player.floor, 8));
          outcome = 'shield_break';
        } else {
          if (db.settings.missileKnockbackEnabled) {
            prevKing.floor = 1;
          } else {
            prevKing.floor = 8;
          }
          towerKingId = uniqueId;
          player.floor = 10;
          outcome = 'direct_take';
        }
      } else {
        towerKingId = uniqueId;
        player.floor = 10;
        outcome = 'direct_take';
      }

      emitFx('missile', {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        giftName,
        coins,
        outcome,
        dethronedNickname: prevKing?.nickname || null,
        frenzy: mult > 1,
      });
    } else if (coins >= 10) {
      // Regalo mediano: +4 pisos (+ Escudo opcional según interruptor)
      const startFloor = player.floor;
      player.floor = Math.min(10, player.floor + 4);
      const shieldGranted = Boolean(db.settings.shieldEnabled);
      if (shieldGranted) {
        player.shieldUntil = now + db.settings.towerShieldSeconds * 1000;
      }

      if (player.floor === 10) {
        if (!towerKingId || towerKingId === uniqueId) {
          towerKingId = uniqueId;
        } else {
          const king = towerPlayers.get(towerKingId);
          if (king && king.shieldUntil <= now) {
            king.floor = 8;
            towerKingId = uniqueId;
          } else {
            player.floor = 9;
          }
        }
      }

      emitFx(shieldGranted ? 'gift_shield' : 'gift_small', {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        giftName,
        coins,
        fromFloor: startFloor,
        toFloor: player.floor,
        shieldSeconds: shieldGranted ? db.settings.towerShieldSeconds : 0,
      });
    } else {
      // Regalo pequeño (1-9 monedas): +1 piso por moneda
      const startFloor = player.floor;
      player.floor = Math.min(10, player.floor + coins);
      let kingHit = false;
      if (player.floor === 10) {
        if (!towerKingId || towerKingId === uniqueId) {
          towerKingId = uniqueId;
        } else {
          const king = towerPlayers.get(towerKingId);
          if (king && king.shieldUntil > now) {
            kingHit = true;
            player.floor = 9;
          } else if (king) {
            king.floor = 9;
            towerKingId = uniqueId;
          }
        }
      }
      emitFx('gift_small', {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        giftName,
        coins,
        fromFloor: startFloor,
        toFloor: player.floor,
        kingHit,
      });
    }
  } else if (game === 'tug') {
    let player = tugPlayers.get(uniqueId);
    if (!player) {
      const redCount = Array.from(tugPlayers.values()).filter((p) => p.team === 'red').length;
      const blueCount = Array.from(tugPlayers.values()).filter((p) => p.team === 'blue').length;
      player = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        team: redCount <= blueCount ? 'red' : 'blue',
        contribution: 0,
        coinsSpent: 0,
        lastActiveAt: now,
      };
      tugPlayers.set(uniqueId, player);
    }

    const force = coins * db.settings.tugCoinForce * mult;
    player.coinsSpent += coins;
    player.contribution += force;
    player.lastActiveAt = now;

    if (player.team === 'red') {
      tugRedScore += force;
      tugPosition = clamp(tugPosition + clamp(coins * 0.65 * mult, 1.5, 42), -100, 100);
    } else {
      tugBlueScore += force;
      tugPosition = clamp(tugPosition - clamp(coins * 0.65 * mult, 1.5, 42), -100, 100);
    }

    emitFx('tug_laser', {
      uniqueId,
      nickname,
      avatarUrl,
      color: loyal.color,
      team: player.team,
      coins,
      force,
      giftName,
      big: coins >= 100,
    });
  } else if (game === 'vault') {
    if (roundStatus !== 'playing') return;

    // Respetar congelamiento de otros atacantes
    if (
      db.settings.vaultDrillFreezeEnabled &&
      vaultFrozenUntil > now &&
      vaultFrozenBy &&
      vaultFrozenBy.uniqueId !== uniqueId
    ) {
      addAdminLog('system', `@${uniqueId}`, 'Ataque bloqueado por congelamiento temporal.');
      emitFx('vault_frozen_block', { uniqueId, nickname });
      return;
    }

    const minDrill = Math.max(10, Number(db.settings.vaultMinDrillCoins) || 50);
    const critMult = clamp(Number(db.settings.vaultDrillCritMultiplier) || 2, 1, 4);
    const isCriticalDrill = coins >= minDrill;
    const baseDamage = coins * mult;
    const damage = isCriticalDrill ? Math.round(baseDamage * critMult) : baseDamage;

    let attacker = vaultAttackers.get(uniqueId);
    if (!attacker) {
      attacker = {
        uniqueId,
        nickname,
        avatarUrl,
        color: loyal.color,
        damage: 0,
        coinsSpent: 0,
        lastActiveAt: now,
      };
      vaultAttackers.set(uniqueId, attacker);
    }
    attacker.damage += damage;
    attacker.coinsSpent += coins;
    attacker.lastActiveAt = now;

    vaultCurrentHp = Math.max(0, vaultCurrentHp - damage);
    vaultLastHitBy = { uniqueId, nickname, avatarUrl, damage };

    if (isCriticalDrill && db.settings.vaultDrillFreezeEnabled) {
      vaultFrozenUntil = now + 3000;
      vaultFrozenBy = { uniqueId, nickname };
    }

    emitFx(isCriticalDrill ? 'vault_drill' : 'vault_hit', {
      uniqueId,
      nickname,
      avatarUrl,
      color: loyal.color,
      coins,
      damage,
      remainingHp: Math.round(vaultCurrentHp),
      layer: getVaultLayer(vaultCurrentHp, db.settings.vaultInitialHp),
      critical: isCriticalDrill,
      frenzy: mult > 1,
    });

    if (vaultCurrentHp <= 0) {
      recordWinner(uniqueId, nickname, avatarUrl, loyal.color, 'vault', 'Golpe final a la Bóveda de Cristal');
    }
  }
}

// ============================================================================
// Conexión Segura con TikTok LIVE Connector v2
// ============================================================================

async function disconnectTikTok(): Promise<void> {
  if (tiktokClient) {
    try {
      await tiktokClient.disconnect();
    } catch {
      // Ignorar errores de cierre si ya estaba desconectado
    }
    tiktokClient = null;
  }
  tiktokConnected = false;
  tiktokConnecting = false;
  tiktokUsername = '';
  broadcastState();
}

async function connectTikTok(rawUsername: string): Promise<{ ok: boolean; error?: string }> {
  const cleanUser = cleanUniqueId(rawUsername);
  if (!cleanUser) {
    return { ok: false, error: 'Ingresa un nombre de usuario válido de TikTok.' };
  }

  await disconnectTikTok();
  tiktokConnecting = true;
  tiktokUsername = cleanUser;
  tiktokLastError = '';
  broadcastState();

  try {
    const connection = new TikTokLiveConnection(cleanUser, {
      processInitialData: false,
      enableExtendedGiftInfo: true,
    });

    connection.on(WebcastEvent.CHAT, (data: any) => {
      try {
        handleChatEvent(
          data?.uniqueId || data?.user?.uniqueId || 'espectador',
          data?.nickname || data?.user?.nickname || 'Jugador',
          data?.profilePictureUrl || data?.user?.profilePicture?.urls?.[0] || '',
          data?.comment || ''
        );
      } catch (err) {
        console.error('[TikTok CHAT]', (err as Error).message);
      }
    });

    connection.on(WebcastEvent.LIKE, (data: any) => {
      try {
        handleLikeEvent(
          data?.uniqueId || data?.user?.uniqueId || 'espectador',
          data?.nickname || data?.user?.nickname || 'Jugador',
          data?.profilePictureUrl || data?.user?.profilePicture?.urls?.[0] || '',
          Number(data?.likeCount) || 1
        );
      } catch (err) {
        console.error('[TikTok LIKE]', (err as Error).message);
      }
    });

    connection.on(WebcastEvent.GIFT, (data: any) => {
      try {
        const giftType = Number(data?.giftType ?? data?.giftDetails?.giftType ?? 0);
        const repeatEnd = Boolean(data?.repeatEnd);
        const repeatCount = Math.max(1, Number(data?.repeatCount) || 1);
        const diamondCount = Math.max(1, Number(data?.diamondCount ?? data?.giftDetails?.diamondCount ?? 1));
        const uniqueId = data?.uniqueId || data?.user?.uniqueId || 'espectador';
        const nickname = data?.nickname || data?.user?.nickname || 'Jugador';
        const avatar = data?.profilePictureUrl || data?.user?.profilePicture?.urls?.[0] || '';
        const giftName = data?.giftName || data?.giftDetails?.giftName || 'Regalo';
        const totalCoins = diamondCount * repeatCount;

        // ANTI-FRAUDE ESTRICTO: Combos giftType === 1 solo se acreditan cuando repeatEnd === true
        if (giftType === 1 && !repeatEnd) {
          emitFx('combo_progress', {
            uniqueId: cleanUniqueId(uniqueId),
            nickname: cleanText(nickname, 24),
            giftName: cleanText(giftName, 24),
            repeatCount,
            previewCoins: totalCoins,
          });
          addAdminLog('combo', `@${uniqueId}`, `Combo en curso: ${giftName} ×${repeatCount} (pendiente cierre)`);
          return;
        }

        // Deduplicación por clave única del paquete
        const dedupeKey = `${data?.msgId || ''}|${uniqueId}|${data?.giftId || giftName}|${data?.groupId || ''}|${repeatCount}|${repeatEnd}`;
        if (data?.msgId && seenGiftKeys.has(dedupeKey)) {
          return;
        }
        seenGiftKeys.add(dedupeKey);
        if (seenGiftKeys.size > MAX_SEEN_GIFTS) {
          const first = seenGiftKeys.values().next().value;
          if (first) seenGiftKeys.delete(first);
        }

        handleConfirmedGift(uniqueId, nickname, avatar, giftName, totalCoins);
        broadcastState();
      } catch (err) {
        console.error('[TikTok GIFT]', (err as Error).message);
      }
    });

    connection.on(ControlEvent.DISCONNECTED, () => {
      tiktokConnected = false;
      tiktokConnecting = false;
      addAdminLog('system', 'TikTok LIVE', `Desconectado de @${cleanUser}`);
      broadcastState();
    });

    connection.on(ControlEvent.ERROR, (err: any) => {
      tiktokLastError = String(err?.message || err || 'Error de conexión');
      addAdminLog('system', 'TikTok LIVE', `Aviso de red: ${tiktokLastError}`);
    });

    await connection.connect();
    tiktokClient = connection;
    tiktokConnected = true;
    tiktokConnecting = false;
    tiktokLastError = '';
    addAdminLog('system', 'TikTok LIVE', `Conectado al directo de @${cleanUser}`);
    broadcastState();
    return { ok: true };
  } catch (err) {
    tiktokConnected = false;
    tiktokConnecting = false;
    tiktokLastError = (err as Error).message || 'No se pudo conectar al directo.';
    addAdminLog('system', 'TikTok LIVE', `Error conectando a @${cleanUser}: ${tiktokLastError}`);
    broadcastState();
    return { ok: false, error: tiktokLastError };
  }
}

// ============================================================================
// Simulador de Pruebas (Laboratorio en admin.html)
// ============================================================================

const SIM_USERS = [
  { id: 'camilo_gg', name: 'Camilo Gamer' },
  { id: 'valen_pro', name: 'Valen Stream' },
  { id: 'sebas_mvp', name: 'Sebas MVP' },
  { id: 'lucia_fps', name: 'Lucía Nova' },
  { id: 'mateo_king', name: 'Mateo King' },
  { id: 'sofia_x', name: 'Sofía Blitz' },
  { id: 'andres_99', name: 'Andrés 99' },
  { id: 'daniela_live', name: 'Daniela Live' },
  { id: 'felipe_col', name: 'Felipe COL' },
  { id: 'isabella_mx', name: 'Isabella MX' },
  { id: 'juank_arena', name: 'JuanK Arena' },
  { id: 'mariana_vip', name: 'Mariana Star' },
  { id: 'diego_clutch', name: 'Diego Clutch' },
  { id: 'laura_ace', name: 'Laura Ace' },
];

function pickSimUser() {
  return SIM_USERS[Math.floor(Math.random() * SIM_USERS.length)];
}

function runSimulatorAction(action: string): void {
  const game = db.settings.activeGame;

  if (action === 'sim_join_10') {
    const shuffled = [...SIM_USERS].sort(() => Math.random() - 0.5).slice(0, 10);
    shuffled.forEach((u, i) => {
      const cmd = game === 'tug' ? (i % 2 === 0 ? 'rojo' : 'azul') : 'yo';
      handleChatEvent(u.id, u.name, '', cmd);
    });
    if (game === 'vault') {
      shuffled.forEach((u) => {
        getOrCreateLoyaltyUser(u.id, u.name, '').points += 2;
      });
      addAdminLog('join', 'Simulador', '10 espectadores entraron listos para atacar la Bóveda.');
    }
    broadcastState();
    return;
  }

  if (action === 'sim_likes') {
    const subset = [...SIM_USERS].sort(() => Math.random() - 0.5).slice(0, 6);
    subset.forEach((u) => {
      handleLikeEvent(u.id, u.name, '', 25 + Math.floor(Math.random() * 35));
    });
    addAdminLog('like', 'Simulador', 'Ráfaga de likes aplicada en vivo.');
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
    handleConfirmedGift(u.id, u.name, '', 'Corazón / GG', 30);
    broadcastState();
    return;
  }

  if (action === 'sim_missile') {
    const u = pickSimUser();
    handleConfirmedGift(u.id, u.name, '', game === 'vault' ? 'Taladro León' : 'Misil León', 500);
    broadcastState();
    return;
  }

  if (action === 'sim_last_10') {
    roundStatus = 'playing';
    roundTimeLeft = 10;
    lastFrenzyAnnounced = false;
    addAdminLog('alert', 'Simulador', 'Reloj ajustado a últimos 10 segundos.');
    if (db.settings.frenzyEnabled) {
      emitFx('frenzy_start', { message: 'Hora Loca activada. Todo vale doble.' });
    }
    broadcastState();
    return;
  }

  if (action === 'sim_combo_streak') {
    const u = pickSimUser();
    let count = 1;
    const iv = setInterval(() => {
      if (count < 5) {
        emitFx('combo_progress', {
          uniqueId: u.id,
          nickname: u.name,
          giftName: 'Rosa',
          repeatCount: count,
          previewCoins: count,
        });
        addAdminLog('combo', `@${u.id}`, `Combo en curso: Rosa ×${count} (sin acreditar aún)`);
        count += 1;
      } else {
        clearInterval(iv);
        handleConfirmedGift(u.id, u.name, '', 'Rosa ×5 (Cierre)', 5);
        broadcastState();
      }
    }, 550);
    return;
  }

  if (action === 'sim_random_battle') {
    runSimulatorAction('sim_join_10');
    let step = 0;
    const iv = setInterval(() => {
      step += 1;
      if (step === 1 || step === 3 || step === 5) runSimulatorAction('sim_likes');
      if (step === 2 || step === 4) runSimulatorAction('sim_rose');
      if (step === 6) runSimulatorAction('sim_shield');
      if (step >= 7) clearInterval(iv);
    }, 900);
    addAdminLog('alert', 'Simulador', 'Escaramuza de prueba iniciada (~6s).');
    return;
  }
}

// ============================================================================
// Bucle de Física y Reloj del Servidor (1 tick por segundo)
// ============================================================================

const gameTickInterval = setInterval(() => {
  // Auto nueva ronda tras celebración del ganador (si está activada)
  if (roundStatus === 'ended' && autoNewRoundAt > 0 && Date.now() >= autoNewRoundAt) {
    autoNewRoundAt = 0;
    resetGameBoard(db.settings.activeGame, true);
    addAdminLog('system', 'Auto-Ronda', `Ronda #${db.roundNumber} iniciada automáticamente.`);
    emitFx('new_round', { roundNumber: db.roundNumber, game: db.settings.activeGame });
    saveDatabaseNow();
    return;
  }

  if (roundStatus !== 'playing') return;

  const mult = getActiveMultiplier();

  // Anuncio automático de Hora Loca al entrar a los últimos N segundos (solo si está activa)
  if (
    db.settings.frenzyEnabled &&
    roundTimeLeft <= db.settings.frenzyThresholdSeconds &&
    roundTimeLeft > 0 &&
    !lastFrenzyAnnounced
  ) {
    lastFrenzyAnnounced = true;
    emitFx('frenzy_start', { message: `Últimos ${db.settings.frenzyThresholdSeconds} segundos. Hora Loca activada.` });
    addAdminLog('alert', 'Sistema', `Hora Loca / Frenesí ×2 activado (últimos ${db.settings.frenzyThresholdSeconds}s).`);
  }

  // Juego 1: El Rey en el Trono suma +10 pts/seg (multiplicado por bono activo)
  if (db.settings.activeGame === 'tower' && towerKingId) {
    const king = towerPlayers.get(towerKingId);
    if (king) {
      king.score += 10 * mult;
    }
  }

  roundTimeLeft -= 1;
  if (roundTimeLeft <= 0) {
    roundTimeLeft = 0;
    closeActiveRound();
  } else {
    broadcastState();
  }
}, 1000);

// ============================================================================
// Autenticación Privada y Rutas HTTP Express
// ============================================================================

function verifyPinTimingSafe(candidate: string): boolean {
  const hash = crypto.createHash('sha256').update(String(candidate || '').trim()).digest();
  return crypto.timingSafeEqual(hash, ADMIN_PIN_HASH);
}

function getBearerToken(req: Request): string {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

function isTokenValid(token: string): boolean {
  if (!token) return false;
  const session = adminSessions.get(token);
  if (!session) return false;
  if (Date.now() > session.expiresAt) {
    adminSessions.delete(token);
    return false;
  }
  return true;
}

function requireAdminAuth(req: Request, res: Response, next: NextFunction): void {
  const token = getBearerToken(req);
  if (!isTokenValid(token)) {
    res.status(401).json({ ok: false, error: 'Acceso restringido. Inicia sesión con tu PIN.' });
    return;
  }
  next();
}

function generateCashCloseReport(): string {
  const lines: string[] = [
    '====================================================',
    '        ARENA LIVE PRO — CIERRE DE CAJA DIARIO      ',
    '====================================================',
    `Fecha operativa: ${db.statsDate}`,
    `Generado: ${new Date().toLocaleString('es-CO')}`,
    `Rondas completadas hoy: ${db.finance.totalRoundsToday}`,
    '',
    '--- RESUMEN FINANCIERO PRIVADO (COP) ---',
    `Diamantes confirmados hoy: ${db.finance.diamondsToday.toLocaleString('es-CO')}`,
    `Tasa neta por diamante: ${formatCop(db.settings.copPerDiamond)}`,
    `Ganancia Bruta del Día: ${formatCop(db.finance.grossCopToday)}`,
    `% Pozo de Premios configurado: ${db.settings.prizePoolPercent}%`,
    `Pozo de Ronda Actual: ${formatCop(db.finance.roundPoolCop)}`,
    `Fondo de Fidelización (${db.settings.loyaltyReserveEnabled ? db.settings.loyaltyReservePercent + '%' : 'Desactivado'}): ${formatCop(db.finance.loyaltyPoolCop)}`,
    `Ganancia Neta Libre Creador: ${formatCop(db.finance.creatorNetCopToday)}`,
    '',
    '--- TOP 5 MÁS ACTIVOS DEL DIRECTO ---',
  ];

  const top5 = getTopLoyalty(5);
  if (top5.length === 0) {
    lines.push('(Sin actividad registrada)');
  } else {
    top5.forEach((u) => {
      lines.push(`#${u.rank} @${u.uniqueId} (${u.nickname}) — ${u.points.toLocaleString('es-CO')} pts`);
    });
  }

  lines.push('', '--- HISTORIAL DE GANADORES VERIFICADOS ---');
  if (db.winnersHistory.length === 0) {
    lines.push('(Sin ganadores registrados)');
  } else {
    db.winnersHistory.forEach((w) => {
      const status = w.delivered ? 'ENTREGADO' : 'PENDIENTE';
      lines.push(
        `Ronda #${w.roundNumber} | ${w.game.toUpperCase()} | @${w.uniqueId} (${w.nickname}) | ${formatCop(w.rewardCop)} | ${status} | ${w.reason}`
      );
    });
  }

  lines.push('', '====================================================');
  return lines.join('\n');
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '256kb' }));
app.use(
  cors({
    origin: true,
    credentials: true,
  })
);

// Endpoint público mínimo para stream.html (blindado sin datos financieros privados)
app.get('/api/public/state', (_req, res) => {
  res.json(buildPublicState());
});

// Login privado por PIN con rate limiting básico
app.post('/api/admin/login', (req, res) => {
  const ip = req.ip || 'local';
  const now = Date.now();
  const attempt = loginAttempts.get(ip);
  if (attempt && now < attempt.resetAt && attempt.count >= 10) {
    res.status(429).json({ ok: false, error: 'Demasiados intentos. Espera unos minutos.' });
    return;
  }

  const pin = String(req.body?.pin ?? '');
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
  const token = getBearerToken(req);
  adminSessions.delete(token);
  res.json({ ok: true });
});

app.get('/api/admin/state', requireAdminAuth, (_req, res) => {
  res.json({ ok: true, state: buildAdminState() });
});

app.get('/api/admin/report', requireAdminAuth, (_req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="cierre-arena-live-${db.statsDate}.txt"`);
  res.send(generateCashCloseReport());
});

app.get('/api/admin/backup', requireAdminAuth, (_req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="backup-arena-live-${db.statsDate}.json"`);
  res.send(JSON.stringify(db, null, 2));
});

app.post('/api/admin/tiktok/connect', requireAdminAuth, async (req, res) => {
  const result = await connectTikTok(String(req.body?.username || ''));
  res.json({ ...result, state: buildAdminState() });
});

app.post('/api/admin/tiktok/disconnect', requireAdminAuth, async (_req, res) => {
  await disconnectTikTok();
  res.json({ ok: true, state: buildAdminState() });
});

app.post('/api/admin/winner/deliver', requireAdminAuth, (req, res) => {
  const winnerId = String(req.body?.id || '');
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

// Rutas directas para las dos interfaces independientes
app.get('/stream.html', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'stream.html'));
});

app.get('/admin.html', (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'admin.html'));
});

// Servidor HTTP + Socket.io
const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: { origin: true, credentials: true },
  transports: ['websocket', 'polling'],
});

io.on('connection', (socket) => {
  // Por defecto todos entran únicamente a la sala pública blindada
  socket.join('public');
  socket.emit('state:update', buildPublicState());

  socket.on('admin:auth', (payload: { token?: string }, ack?: (res: { ok: boolean; state?: any; error?: string }) => void) => {
    const token = String(payload?.token || '');
    if (!isTokenValid(token)) {
      ack?.({ ok: false, error: 'Sesión no válida.' });
      return;
    }
    socket.data.isAdmin = true;
    socket.join('admin');
    const st = buildAdminState();
    socket.emit('admin:state', st);
    ack?.({ ok: true, state: st });
  });

  socket.on('admin:action', async (payload: { action?: string; data?: Record<string, any> }, ack?: (res: { ok: boolean; error?: string }) => void) => {
    if (!socket.data.isAdmin) {
      ack?.({ ok: false, error: 'No autorizado.' });
      return;
    }

    const action = String(payload?.action || '');
    const data = payload?.data || {};

    try {
      switch (action) {
        case 'switch_game': {
          const g = String(data.game || '') as GameId;
          if (['tower', 'tug', 'vault'].includes(g)) {
            db.settings.activeGame = g;
            resetGameBoard(g, false);
            addAdminLog('system', 'Admin', `Juego cambiado a ${g.toUpperCase()}`);
            emitFx('game_switch', { game: g });
          }
          break;
        }
        case 'pause_toggle': {
          if (roundStatus === 'playing') {
            roundStatus = 'paused';
            addAdminLog('system', 'Admin', 'Reloj de ronda pausado.');
          } else if (roundStatus === 'paused') {
            roundStatus = 'playing';
            addAdminLog('system', 'Admin', 'Reloj de ronda reanudado.');
          }
          broadcastState();
          break;
        }
        case 'add_time_60': {
          roundTimeLeft += 60;
          if (roundStatus === 'paused') roundStatus = 'playing';
          addAdminLog('system', 'Admin', 'Tiempo extra añadido (+60s).');
          broadcastState();
          break;
        }
        case 'close_round': {
          closeActiveRound('Cierre manual por dirección de torneo');
          break;
        }
        case 'new_round': {
          resetGameBoard(db.settings.activeGame, true);
          addAdminLog('system', 'Admin', `Ronda #${db.roundNumber} iniciada.`);
          emitFx('new_round', { roundNumber: db.roundNumber, game: db.settings.activeGame });
          saveDatabaseNow();
          break;
        }
        case 'update_settings': {
          if (Number.isFinite(Number(data.copPerDiamond))) {
            db.settings.copPerDiamond = clamp(Number(data.copPerDiamond), 1, 5000);
          }
          if (Number.isFinite(Number(data.prizePoolPercent))) {
            db.settings.prizePoolPercent = clamp(Number(data.prizePoolPercent), 0, 100);
          }
          if (typeof data.loyaltyReserveEnabled === 'boolean') {
            db.settings.loyaltyReserveEnabled = data.loyaltyReserveEnabled;
          }
          if (Number.isFinite(Number(data.loyaltyReservePercent))) {
            db.settings.loyaltyReservePercent = clamp(Number(data.loyaltyReservePercent), 0, 40);
          }
          if (Number.isFinite(Number(data.roundDurationSeconds))) {
            db.settings.roundDurationSeconds = clamp(Math.round(Number(data.roundDurationSeconds)), 30, 1800);
          }
          if (Number.isFinite(Number(data.towerLikeThreshold))) {
            db.settings.towerLikeThreshold = clamp(Math.round(Number(data.towerLikeThreshold)), 5, 200);
          }
          if (Number.isFinite(Number(data.towerShieldSeconds))) {
            db.settings.towerShieldSeconds = clamp(Math.round(Number(data.towerShieldSeconds)), 5, 90);
          }
          if (typeof data.tugTeamRedName === 'string' && data.tugTeamRedName.trim()) {
            db.settings.tugTeamRedName = cleanText(data.tugTeamRedName, 18);
          }
          if (typeof data.tugTeamBlueName === 'string' && data.tugTeamBlueName.trim()) {
            db.settings.tugTeamBlueName = cleanText(data.tugTeamBlueName, 18);
          }
          if (Number.isFinite(Number(data.tugCoinForce))) {
            db.settings.tugCoinForce = clamp(Math.round(Number(data.tugCoinForce)), 5, 500);
          }
          if (Number.isFinite(Number(data.tugLikeForce))) {
            db.settings.tugLikeForce = clamp(Math.round(Number(data.tugLikeForce)), 1, 20);
          }
          if (Number.isFinite(Number(data.vaultInitialHp))) {
            const newHp = clamp(Math.round(Number(data.vaultInitialHp)), 100, 50000);
            db.settings.vaultInitialHp = newHp;
            if (db.settings.activeGame === 'vault' && vaultCurrentHp > newHp) {
              vaultCurrentHp = newHp;
            }
          }
          // Interruptores y parámetros de bonos
          const boolFields: Array<keyof DatabaseSchema['settings']> = [
            'frenzyEnabled', 'loyaltyPointsEnabled', 'loyaltyChatBonusEnabled',
            'loyaltyLikeBonusEnabled', 'loyaltyGiftBonusEnabled', 'shieldEnabled',
            'missileKnockbackEnabled', 'likesClimbEnabled', 'suddenDeathEnabled',
            'vaultDrillFreezeEnabled', 'autoNewRoundEnabled', 'streamAnnouncementsEnabled',
          ];
          for (const key of boolFields) {
            if (typeof data[key] === 'boolean') {
              (db.settings as any)[key] = data[key];
            }
          }
          if (Number.isFinite(Number(data.frenzyThresholdSeconds))) {
            db.settings.frenzyThresholdSeconds = clamp(Math.round(Number(data.frenzyThresholdSeconds)), 15, 180);
          }
          if ([1, 2, 3].includes(Number(data.manualMultiplier))) {
            const prev = db.settings.manualMultiplier;
            db.settings.manualMultiplier = Number(data.manualMultiplier) as 1 | 2 | 3;
            if (prev !== db.settings.manualMultiplier) {
              emitFx('multiplier_change', {
                multiplier: db.settings.manualMultiplier,
                message: db.settings.manualMultiplier > 1
                  ? `Bono Turbo ×${db.settings.manualMultiplier} activado en toda la arena.`
                  : 'Multiplicador vuelto a velocidad normal ×1.',
              });
            }
          }
          if (Number.isFinite(Number(data.loyaltyChatPoints))) {
            db.settings.loyaltyChatPoints = clamp(Math.round(Number(data.loyaltyChatPoints)), 0, 50);
          }
          if (Number.isFinite(Number(data.loyaltyLikePointsPer10))) {
            db.settings.loyaltyLikePointsPer10 = clamp(Math.round(Number(data.loyaltyLikePointsPer10)), 0, 50);
          }
          if (Number.isFinite(Number(data.loyaltyGiftPointsPerCoin))) {
            db.settings.loyaltyGiftPointsPerCoin = clamp(Math.round(Number(data.loyaltyGiftPointsPerCoin)), 0, 200);
          }
          if (Number.isFinite(Number(data.towerMaxLikeFloor))) {
            db.settings.towerMaxLikeFloor = clamp(Math.round(Number(data.towerMaxLikeFloor)), 2, 9);
          }
          if (Number.isFinite(Number(data.towerJoinBonusFloors))) {
            db.settings.towerJoinBonusFloors = clamp(Math.round(Number(data.towerJoinBonusFloors)), 0, 4);
          }
          if (Number.isFinite(Number(data.suddenDeathSeconds))) {
            db.settings.suddenDeathSeconds = clamp(Math.round(Number(data.suddenDeathSeconds)), 10, 120);
          }
          if (Number.isFinite(Number(data.vaultDrillCritMultiplier))) {
            db.settings.vaultDrillCritMultiplier = clamp(Number(data.vaultDrillCritMultiplier), 1, 4);
          }
          if (Number.isFinite(Number(data.vaultMinDrillCoins))) {
            db.settings.vaultMinDrillCoins = clamp(Math.round(Number(data.vaultMinDrillCoins)), 10, 500);
          }
          if (Number.isFinite(Number(data.roundWinnerDurationSec))) {
            db.settings.roundWinnerDurationSec = clamp(Math.round(Number(data.roundWinnerDurationSec)), 6, 30);
          }
          if (typeof data.tickerMessage === 'string') {
            db.settings.tickerMessage = String(data.tickerMessage).replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ').trim().slice(0, 110);
          }
          saveDatabaseNow();
          addAdminLog('system', 'Admin', 'Ajustes y bonos actualizados en vivo.');
          broadcastState();
          break;
        }
        case 'inject_pool_bonus': {
          const amount = clamp(Math.round(Number(data.amountCop) || 0), -500000, 1000000);
          if (amount === 0) break;
          db.finance.roundPoolCop = Math.max(0, db.finance.roundPoolCop + amount);
          saveDatabaseNow();
          addAdminLog('alert', 'Bono Pozo', `${amount > 0 ? '+' : ''}${formatCop(amount)} ajustado en el pozo de ronda.`);
          if (amount > 0) {
            emitFx('pool_bonus', {
              amountCop: amount,
              message: `Bono extra sumado a la recompensa de ronda: +${formatCop(amount)}`,
            });
          }
          broadcastState();
          break;
        }
        case 'send_announcement': {
          const msg = cleanText(data.message, 110);
          if (!msg) break;
          const speak = Boolean(data.speak);
          addAdminLog('alert', 'Anuncio', msg);
          emitFx('admin_announcement', { message: msg, speak });
          break;
        }
        case 'player_mod': {
          const targetId = cleanUniqueId(data.uniqueId);
          const op = String(data.op || '');
          const game = db.settings.activeGame;
          if (game === 'tower') {
            const p = towerPlayers.get(targetId);
            if (p) {
              if (op === 'boost') {
                p.floor = Math.min(10, p.floor + 1);
                p.score += 50;
                if (p.floor === 10 && !towerKingId) towerKingId = p.uniqueId;
                addAdminLog('system', 'Moderación', `@${targetId} subió +1 piso (+50 pts).`);
              } else if (op === 'strip_shield') {
                p.shieldUntil = 0;
                addAdminLog('system', 'Moderación', `Escudo retirado a @${targetId}.`);
              } else if (op === 'kick') {
                towerPlayers.delete(targetId);
                if (towerKingId === targetId) towerKingId = null;
                addAdminLog('system', 'Moderación', `@${targetId} removido de la ronda.`);
              }
            }
          } else if (game === 'tug' && op === 'kick') {
            tugPlayers.delete(targetId);
            addAdminLog('system', 'Moderación', `@${targetId} removido de Imperios.`);
          } else if (game === 'vault' && op === 'kick') {
            vaultAttackers.delete(targetId);
            addAdminLog('system', 'Moderación', `@${targetId} removido de Bóveda.`);
          }
          broadcastState();
          break;
        }
        case 'proclaim_loyalty': {
          const top3 = getTopLoyalty(3);
          if (top3.length === 0) {
            ack?.({ ok: false, error: 'Aún no hay suficientes participantes activos.' });
            return;
          }
          loyaltyPodiumOverlay = {
            entries: top3,
            expiresAt: Date.now() + 20_000,
          };
          addAdminLog('win', 'Fidelización', `Podio Top 3 proclamado. Líder: @${top3[0].uniqueId}`);
          emitFx('loyalty_podium', { entries: top3 });
          broadcastState();
          break;
        }
        case 'reset_day_finance': {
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
          addAdminLog('system', 'Admin', 'Caja del día reiniciada a cero.');
          broadcastState();
          break;
        }
        case 'reset_loyalty': {
          db.loyaltyUsers = {};
          saveDatabaseNow();
          addAdminLog('system', 'Admin', 'Tabla de fidelización reiniciada.');
          broadcastState();
          break;
        }
        case 'sim_join_10':
        case 'sim_likes':
        case 'sim_rose':
        case 'sim_shield':
        case 'sim_missile':
        case 'sim_last_10':
        case 'sim_combo_streak':
        case 'sim_random_battle': {
          runSimulatorAction(action);
          break;
        }
        default:
          ack?.({ ok: false, error: 'Acción desconocida.' });
          return;
      }
      ack?.({ ok: true });
    } catch (err) {
      ack?.({ ok: false, error: (err as Error).message });
    }
  });
});

// Integración Vite en desarrollo o dist/ en producción
async function bootstrap() {
  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    if (fs.existsSync(PUBLIC_DIR)) {
      app.use(express.static(PUBLIC_DIR));
    }
    if (fs.existsSync(DIST_DIR)) {
      app.use(express.static(DIST_DIR));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api') || req.path.startsWith('/socket.io')) {
          return next();
        }
        res.sendFile(path.join(DIST_DIR, 'index.html'));
      });
    }
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`ARENA LIVE PRO activo en http://localhost:${PORT}`);
    console.log(`  Pantalla de Transmisión (9:16): http://localhost:${PORT}/stream.html`);
    console.log(`  Centro de Comando Privado:      http://localhost:${PORT}/admin.html`);
  });
}

function gracefulShutdown() {
  clearInterval(autoSaveInterval);
  clearInterval(gameTickInterval);
  saveDatabaseNow();
  process.exit(0);
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);

bootstrap();
