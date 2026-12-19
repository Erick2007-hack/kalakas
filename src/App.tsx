import { useEffect, useMemo, useState } from 'react';
import { io, type Socket } from 'socket.io-client';
import { Check, Copy, ExternalLink, Shield, Swords, Crown, Vault } from 'lucide-react';

interface PublicLoyaltyEntry {
  rank: number;
  uniqueId: string;
  nickname: string;
  points: number;
}

interface PublicState {
  activeGame: 'tower' | 'tug' | 'vault';
  roundNumber: number;
  roundStatus: 'idle' | 'playing' | 'paused' | 'ended';
  timeLeft: number;
  isFrenzy: boolean;
  activeMultiplier?: number;
  manualMultiplier?: number;
  roundPoolCop: number;
  topLoyalty: PublicLoyaltyEntry[];
  tiktokConnected: boolean;
}

const GAME_CATALOG: Array<{
  id: 'tower' | 'tug' | 'vault';
  title: string;
  summary: string;
  icon: typeof Crown;
}> = [
  {
    id: 'tower',
    title: 'La Torre del Rey',
    summary: '10 pisos verticales, escudo de energía de 20s y misil teledirigido al Trono Dorado.',
    icon: Crown,
  },
  {
    id: 'tug',
    title: 'Guerra de Imperios',
    summary: 'Tira y afloja en vivo con rayos láser hacia el núcleo de plasma y muerte súbita automática.',
    icon: Swords,
  },
  {
    id: 'vault',
    title: 'La Bóveda de Cristal',
    summary: '4 capas blindadas con daño por monedas, taladro crítico con congelamiento y golpe final.',
    icon: Vault,
  },
];

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

function formatCop(value: number): string {
  return `$${Math.round(value || 0).toLocaleString('es-CO')} COP`;
}

export default function App() {
  const [state, setState] = useState<PublicState | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const socket: Socket = io({ transports: ['websocket', 'polling'] });
    socket.on('state:update', (nextState: PublicState) => {
      setState(nextState);
    });
    return () => {
      socket.disconnect();
    };
  }, []);

  const streamUrl = useMemo(() => {
    if (typeof window === 'undefined') return '/stream.html';
    return `${window.location.origin}/stream.html`;
  }, []);

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(streamUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const activeGameLabel =
    state?.activeGame === 'tug'
      ? 'Guerra de Imperios'
      : state?.activeGame === 'vault'
      ? 'La Bóveda de Cristal'
      : 'La Torre del Rey';

  return (
    <div className="min-h-screen bg-[#060911] text-slate-100">
      <header className="sticky top-0 z-20 border-b border-slate-800/80 bg-[#060911]/95 backdrop-blur-md">
        <div className="mx-auto flex h-16 max-w-[1280px] items-center justify-between gap-8 px-6">
          <a
            href="/"
            className="font-display text-2xl font-extrabold tracking-wide text-white whitespace-nowrap shrink-0"
          >
            ARENA LIVE PRO
          </a>

          <nav className="hidden md:flex items-center gap-6 text-sm font-medium text-slate-400">
            <a href="#monitor" className="hover:text-white transition-colors whitespace-nowrap shrink-0">
              Monitor 9:16
            </a>
            <a href="#juegos" className="hover:text-white transition-colors whitespace-nowrap shrink-0">
              Juegos
            </a>
            <a
              href="/stream.html"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Pantalla Stream
            </a>
            <a
              href="/admin.html"
              className="hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Centro de Comando
            </a>
          </nav>

          <a
            href="/admin.html"
            className="inline-flex items-center gap-2 rounded-lg bg-amber-500 px-4 py-2 text-xs font-bold text-slate-950 hover:bg-amber-400 transition-colors whitespace-nowrap shrink-0"
          >
            <Shield className="h-3.5 w-3.5" />
            Abrir Admin
          </a>
        </div>
      </header>

      <main className="mx-auto max-w-[1280px] px-6 py-10">
        <div className="grid grid-cols-1 gap-10 lg:grid-cols-12 lg:items-start">
          {/* Columna izquierda: Vista previa 9:16 real de stream.html */}
          <section id="monitor" className="lg:col-span-5 flex flex-col items-center">
            <div className="w-full max-w-[390px] overflow-hidden rounded-2xl border border-slate-800 bg-black shadow-2xl">
              <div className="aspect-[9/16] w-full">
                <iframe
                  src="/stream.html"
                  title="Vista previa en vivo de ARENA LIVE PRO 9:16"
                  className="h-full w-full border-0"
                />
              </div>
            </div>
            <div className="mt-3 flex w-full max-w-[390px] items-center justify-between text-xs text-slate-400">
              <span>Formato 1080×1920 · 9:16</span>
              <a
                href="/stream.html"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 font-medium text-amber-400 hover:text-amber-300"
              >
                Abrir pantalla completa
                <ExternalLink className="h-3.5 w-3.5" />
              </a>
            </div>
          </section>

          {/* Columna derecha: Información operativa y enlaces rápidos */}
          <section className="lg:col-span-7 flex flex-col gap-8">
            <div>
              <p className="text-xs font-medium text-slate-400">
                Estudio de Torneos en Tiempo Real · TikTok LIVE
              </p>
              <h1 className="font-display mt-2 text-5xl font-extrabold leading-[0.95] text-white sm:text-6xl text-balance">
                Controla tu transmisión interactiva con tres juegos en vivo
              </h1>
              <p className="mt-4 max-w-2xl text-[15px] leading-relaxed text-slate-300">
                Captura la pantalla 9:16 directamente en TikTok LIVE Studio mientras gestionas
                rondas, física, simulaciones y contabilidad privada en COP desde tu panel protegido con PIN.
              </p>
            </div>

            {/* Resumen público en tiempo real (cero datos financieros privados) */}
            <div className="grid grid-cols-3 gap-4 border-y border-slate-800/90 py-6">
              <div>
                <div className="text-xs text-slate-400">Juego activo</div>
                <div className="mt-1 text-base font-semibold text-white truncate">
                  {activeGameLabel}
                </div>
                <div className="mt-0.5 text-xs text-slate-500">
                  Ronda #{state?.roundNumber ?? 1}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-400">Reloj de ronda</div>
                <div className="font-mono-tabular mt-1 text-xl font-bold text-white">
                  {formatClock(state?.timeLeft ?? 180)}
                </div>
                <div className="mt-0.5 text-xs text-slate-500">
                  {state?.isFrenzy
                    ? `Hora Loca ×${state.activeMultiplier || 2}`
                    : (state?.manualMultiplier || 1) > 1
                    ? `Bono Turbo ×${state?.manualMultiplier}`
                    : state?.roundStatus === 'paused'
                    ? 'En pausa'
                    : 'En curso'}
                </div>
              </div>
              <div>
                <div className="text-xs text-slate-400">Recompensa de ronda</div>
                <div className="font-mono-tabular mt-1 text-xl font-bold text-amber-400">
                  {formatCop(state?.roundPoolCop ?? 0)}
                </div>
                <div className="mt-0.5 text-xs text-slate-500">
                  Monto público visible
                </div>
              </div>
            </div>

            {/* URL para TikTok LIVE Studio */}
            <div className="rounded-xl border border-slate-800 bg-[#0d1422] p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-semibold text-white">
                    Fuente web para TikTok LIVE Studio
                  </h2>
                  <p className="mt-0.5 text-xs text-slate-400">
                    Pega este enlace en una fuente de navegador de 1080×1920 píxeles.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleCopyUrl}
                  className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-semibold text-slate-100 hover:border-amber-500/70 transition-colors whitespace-nowrap"
                >
                  {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
                  {copied ? 'Copiado' : 'Copiar enlace'}
                </button>
              </div>
              <div className="font-mono-tabular mt-3 overflow-x-auto rounded-lg bg-[#070b14] px-3.5 py-2.5 text-xs text-cyan-300 border border-slate-800/80">
                {streamUrl}
              </div>
            </div>

            {/* Accesos principales */}
            <div className="flex flex-wrap items-center gap-3">
              <a
                href="/admin.html"
                className="inline-flex items-center gap-2 rounded-lg bg-amber-500 px-5 py-2.5 text-sm font-bold text-slate-950 hover:bg-amber-400 transition-colors"
              >
                <Shield className="h-4 w-4" />
                Ir al Centro de Comando (PIN)
              </a>
              <a
                href="/stream.html"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-5 py-2.5 text-sm font-semibold text-white hover:border-slate-500 transition-colors"
              >
                Abrir stream en pestaña nueva
                <ExternalLink className="h-4 w-4" />
              </a>
            </div>

            {/* Catálogo de 3 juegos */}
            <div id="juegos" className="grid grid-cols-1 gap-3 sm:grid-cols-3 pt-2">
              {GAME_CATALOG.map((g) => {
                const Icon = g.icon;
                const isActive = state?.activeGame === g.id;
                return (
                  <div
                    key={g.id}
                    className={`rounded-xl border p-4 transition-colors ${
                      isActive
                        ? 'border-amber-500/60 bg-amber-500/5'
                        : 'border-slate-800 bg-[#0d1422]'
                    }`}
                  >
                    <div className="flex items-center gap-2 text-sm font-semibold text-white">
                      <Icon className={`h-4 w-4 ${isActive ? 'text-amber-400' : 'text-slate-400'}`} />
                      <span>{g.title}</span>
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-400">{g.summary}</p>
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      </main>
    </div>
  );
}
