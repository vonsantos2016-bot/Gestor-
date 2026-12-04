import { useState } from 'react';
import { Check, CheckCircle2, Copy, QrCode, X } from 'lucide-react';
import { api } from '../lib/api';
import type { PixCharge } from '../types';
import { formatCurrencyBRL, formatDateTimePtBr } from './StatusLabel';

interface PixModalProps {
  open: boolean;
  charge: PixCharge | null;
  title?: string;
  subtitle?: string;
  onClose: () => void;
  onPaymentConfirmed?: () => void;
}

export function PixModal({
  open,
  charge,
  title = 'Cobrança Pix Gerada',
  subtitle,
  onClose,
  onPaymentConfirmed,
}: PixModalProps) {
  const [copied, setCopied] = useState(false);
  const [simulating, setSimulating] = useState(false);
  const [paidStatus, setPaidStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (!open || !charge) return null;

  const isPaid = paidStatus === 'PAID' || charge.status === 'PAID';

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(charge.brCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Não foi possível copiar automaticamente. Selecione o código manualmente.');
    }
  };

  const handleSimulateWebhook = async () => {
    setSimulating(true);
    setError(null);
    try {
      await api.triggerPaymentWebhook(charge.provider, charge.tenantId, charge.txid);
      setPaidStatus('PAID');
      onPaymentConfirmed?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha ao simular confirmação.');
    } finally {
      setSimulating(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50">
      <div
        role="dialog"
        aria-modal="true"
        className="w-full max-w-md bg-white border border-slate-200 rounded-xl overflow-hidden"
      >
        <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between gap-4">
          <div className="flex items-center gap-2 min-w-0">
            <QrCode className="w-5 h-5 text-blue-700 shrink-0" />
            <div className="min-w-0">
              <h2 className="font-display text-base font-semibold text-slate-900 truncate">
                {title}
              </h2>
              {subtitle && <p className="text-xs text-slate-500 truncate">{subtitle}</p>}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-slate-700 rounded-lg"
            aria-label="Fechar modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-6 space-y-5">
          <div className="flex items-baseline justify-between border-b border-slate-100 pb-4">
            <div>
              <p className="text-xs text-slate-500">Valor da cobrança</p>
              <p className="font-display text-2xl font-bold text-slate-900 tabular-nums">
                {formatCurrencyBRL(charge.amountCents)}
              </p>
            </div>
            <div className="text-right">
              <p className="text-xs text-slate-500">Provedor · Modo</p>
              <p className="text-xs font-medium text-slate-700">
                {charge.provider} · {charge.sandbox ? 'Sandbox' : 'Produção'}
              </p>
            </div>
          </div>

          {isPaid ? (
            <div className="p-4 rounded-lg bg-emerald-50 border border-emerald-200 text-center space-y-2">
              <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
              <p className="text-sm font-semibold text-emerald-900">
                Pagamento Pix Confirmado via Webhook
              </p>
              <p className="text-xs text-emerald-700">
                A conciliação automática foi registrada e o vencimento atualizado.
              </p>
            </div>
          ) : (
            <div className="flex flex-col items-center">
              <div className="p-3 bg-white border border-slate-200 rounded-lg">
                <img
                  src={charge.qrCodeDataUrl}
                  alt={`QR Code Pix ${charge.txid}`}
                  referrerPolicy="no-referrer"
                  className="w-48 h-48 object-contain"
                />
              </div>
              <p className="mt-2 text-xs text-slate-500 tabular-nums">
                TXID: <span className="font-mono text-slate-700">{charge.txid}</span> · Expira em{' '}
                {formatDateTimePtBr(charge.expiresAt)}
              </p>
            </div>
          )}

          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1.5">
              Pix Copia e Cola
            </label>
            <div className="flex gap-2">
              <input
                type="text"
                readOnly
                value={charge.brCode}
                className="flex-1 min-w-0 px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-200 rounded-lg text-slate-700"
              />
              <button
                type="button"
                onClick={handleCopy}
                className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
                {copied ? 'Copiado' : 'Copiar'}
              </button>
            </div>
          </div>

          {error && (
            <p className="text-xs text-red-700 bg-red-50 border border-red-200 rounded-lg p-3">
              {error}
            </p>
          )}

          <div className="flex items-center justify-between gap-3 pt-2 border-t border-slate-100">
            {!isPaid && charge.sandbox ? (
              <button
                type="button"
                onClick={handleSimulateWebhook}
                disabled={simulating}
                className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-slate-100 hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                {simulating ? 'Conciliando...' : 'Simular Webhook Pago'}
              </button>
            ) : !isPaid ? (
              <span className="text-[11px] text-slate-500">
                Aguardando confirmação automática em Produção
              </span>
            ) : (
              <span />
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-200 hover:bg-slate-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              Fechar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
