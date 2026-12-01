import { useCallback, useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  QrCode,
  ShieldCheck,
} from 'lucide-react';
import { api } from '../lib/api';
import type { PublicPayInfo } from '../types';
import { formatCurrencyBRL } from '../components/StatusLabel';

interface PublicPayPageProps {
  chargeToken: string;
}

function formatCountdown(expiresAtIso: string, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((new Date(expiresAtIso).getTime() - nowMs) / 1000));
  if (diffSec <= 0) return '00:00:00';
  const hrs = Math.floor(diffSec / 3600);
  const mins = Math.floor((diffSec % 3600) / 60);
  const secs = diffSec % 60;
  return [hrs, mins, secs].map((v) => String(v).padStart(2, '0')).join(':');
}

export function PublicPayPage({ chargeToken }: PublicPayPageProps) {
  const [info, setInfo] = useState<PublicPayInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const fetchInfo = useCallback(async () => {
    try {
      const data = await api.getPublicPayInfo(chargeToken);
      setInfo(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Cobrança PIX não encontrada.');
    } finally {
      setLoading(false);
    }
  }, [chargeToken]);

  useEffect(() => {
    void fetchInfo();
  }, [fetchInfo]);

  // Countdown tick
  useEffect(() => {
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  // Poll every 3 seconds while pending
  useEffect(() => {
    if (!info || info.status !== 'PENDING') return;
    const id = setInterval(() => {
      void fetchInfo();
    }, 3000);
    return () => clearInterval(id);
  }, [info, fetchInfo]);

  const handleCopy = async () => {
    if (!info?.brCode) return;
    try {
      await navigator.clipboard.writeText(info.brCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      // ignore
    }
  };

  const handleSandboxConfirm = async () => {
    setSimulating(true);
    try {
      await api.simulatePublicPay(chargeToken);
      await fetchInfo();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao simular pagamento.');
    } finally {
      setSimulating(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-950 flex items-center justify-center p-4">
        <div className="w-full max-w-md h-96 bg-slate-900 border border-slate-800 rounded-2xl animate-pulse" />
      </div>
    );
  }

  if (error || !info) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-2xl p-8 text-center space-y-3">
          <AlertCircle className="w-10 h-10 text-red-400 mx-auto" />
          <h1 className="font-display text-lg font-bold text-white">Link de pagamento indisponível</h1>
          <p className="text-sm text-slate-400">{error || 'Cobrança não localizada.'}</p>
        </div>
      </div>
    );
  }

  const isPaid = info.status === 'PAID';
  const isExpired = info.status === 'EXPIRED';

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col items-center justify-center p-4 sm:p-6">
      <div className="w-full max-w-md bg-slate-900 border border-slate-800 border-t-4 border-t-sky-500 rounded-2xl overflow-hidden shadow-2xl">
        {/* Header */}
        <div className="px-6 py-5 border-b border-slate-800 flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-sky-400 uppercase tracking-wider">
              Pagamento PIX Seguro
            </p>
            <h1 className="font-display text-lg font-bold text-white truncate mt-0.5">
              {info.merchantName}
            </h1>
          </div>
          <QrCode className="w-6 h-6 text-sky-400 shrink-0" />
        </div>

        <div className="p-6 space-y-6">
          {/* Summary */}
          <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-4 space-y-2">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>Cliente</span>
              <span className="font-medium text-slate-200">{info.customerNameMasked}</span>
            </div>
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span>Descrição</span>
              <span className="font-medium text-slate-200 text-right max-w-[220px] truncate">
                {info.description}
              </span>
            </div>
            <div className="pt-2 border-t border-slate-800 flex items-baseline justify-between">
              <span className="text-xs text-slate-400">Valor a pagar</span>
              <span className="font-display text-2xl font-bold text-white tabular-nums">
                {formatCurrencyBRL(info.amountCents)}
              </span>
            </div>
          </div>

          {/* State body */}
          {isPaid ? (
            <div className="p-6 rounded-xl bg-emerald-950/50 border border-emerald-700/70 text-center space-y-3">
              <CheckCircle2 className="w-12 h-12 text-emerald-400 mx-auto" />
              <h2 className="font-display text-lg font-bold text-emerald-200">
                Pagamento Confirmado!
              </h2>
              <p className="text-xs text-emerald-300/90 leading-relaxed">
                Seu PIX foi compensado automaticamente. Sua renovação ou entrega já foi processada e
                enviada no seu WhatsApp.
              </p>
              <p className="text-[11px] font-mono text-emerald-400/80 tabular-nums">
                TXID: {info.txid}
              </p>
            </div>
          ) : isExpired ? (
            <div className="p-6 rounded-xl bg-red-950/40 border border-red-800/70 text-center space-y-2">
              <AlertCircle className="w-10 h-10 text-red-400 mx-auto" />
              <h2 className="font-display text-base font-bold text-red-200">Cobrança Expirada</h2>
              <p className="text-xs text-red-300/80">
                O prazo deste QR Code encerrou. Solicite uma nova cobrança pelo WhatsApp.
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-col items-center space-y-3">
                <div className="p-3 bg-white rounded-xl border border-slate-700">
                  <img
                    src={info.qrCodeDataUrl}
                    alt={`QR Code PIX ${info.txid}`}
                    className="w-52 h-52 object-contain"
                  />
                </div>
                <div className="inline-flex items-center gap-1.5 text-xs font-mono tabular-nums text-amber-300">
                  <Clock className="w-3.5 h-3.5" />
                  <span>Expira em {formatCountdown(info.expiresAt, nowMs)}</span>
                </div>
              </div>

              <div className="space-y-2.5">
                <label className="block text-xs font-medium text-slate-300">
                  Código PIX Copia e Cola
                </label>
                <input
                  type="text"
                  readOnly
                  value={info.brCode}
                  aria-label="Código PIX Copia e Cola"
                  className="w-full px-3 py-2.5 text-xs font-mono bg-slate-950 border border-slate-700 rounded-lg text-slate-200"
                />
                <button
                  type="button"
                  onClick={handleCopy}
                  className="w-full inline-flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold text-white bg-sky-600 hover:bg-sky-500 rounded-xl transition-colors"
                >
                  {copied ? (
                    <>
                      <Check className="w-4 h-4" />
                      Código PIX Copiado!
                    </>
                  ) : (
                    <>
                      <Copy className="w-4 h-4" />
                      Copiar Código PIX em 1 Clique
                    </>
                  )}
                </button>
              </div>

              {info.sandbox && (
                <button
                  type="button"
                  disabled={simulating}
                  onClick={handleSandboxConfirm}
                  className="w-full px-4 py-2.5 text-xs font-medium text-amber-200 bg-amber-950/60 border border-amber-800 hover:bg-amber-900/60 rounded-xl transition-colors disabled:opacity-50"
                >
                  {simulating ? 'Processando simulação...' : 'Simular Pagamento (Modo Preview)'}
                </button>
              )}
            </>
          )}

          <div className="pt-4 border-t border-slate-800 flex items-center justify-between text-[11px] text-slate-500">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="w-3.5 h-3.5 text-emerald-500" />
              Processado via {info.providerName}
            </span>
            <span className="font-mono tabular-nums">{info.txid}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
