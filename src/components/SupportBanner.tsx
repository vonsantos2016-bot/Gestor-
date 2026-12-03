import { useEffect, useState } from 'react';
import { LifeBuoy, MessageCircle, PlayCircle } from 'lucide-react';
import { api } from '../lib/api';
import type { PublicSupportInfo } from '../types';

interface SupportBannerProps {
  kind: 'gateway' | 'server';
}

function isSafeHttpUrl(raw: string): boolean {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function buildWaMeUrl(digitsInput: string, message: string): string {
  const digits = String(digitsInput || '').replace(/\D/g, '').replace(/^0+/, '');
  if (!digits || digits.length < 10) return '';
  const waTarget =
    digits.startsWith('55') && (digits.length === 12 || digits.length === 13)
      ? digits
      : digits.length === 10 || digits.length === 11
        ? `55${digits}`
        : digits;
  return `https://wa.me/${waTarget}?text=${encodeURIComponent(message)}`;
}

export function SupportBanner({ kind }: SupportBannerProps) {
  const [info, setInfo] = useState<PublicSupportInfo | null>(null);

  useEffect(() => {
    let active = true;
    api
      .getSupportInfo()
      .then((data) => {
        if (active) setInfo(data);
      })
      .catch(() => {
        // Oculta silenciosamente caso falhe ao consultar
      });
    return () => {
      active = false;
    };
  }, []);

  if (!info) return null;

  const isGateway = kind === 'gateway';
  const prefilledMessage = isGateway
    ? 'Olá! Preciso de ajuda para integrar meu gateway de pagamento no PainelSync.'
    : 'Olá! Preciso de ajuda para integrar meu painel externo no PainelSync.';

  const waHref = buildWaMeUrl(info.whatsappDigits, prefilledMessage);
  const rawTutorial = isGateway ? info.gatewayTutorialUrl : info.panelTutorialUrl;
  const tutorialHref = isSafeHttpUrl(rawTutorial) ? rawTutorial.trim() : '';

  if (!waHref && !tutorialHref) {
    return null;
  }

  return (
    <div className="bg-blue-50/70 border border-blue-200/80 rounded-xl px-4 py-3.5 flex flex-col md:flex-row md:items-center justify-between gap-3">
      <div className="flex items-start md:items-center gap-3 min-w-0">
        <div className="w-8 h-8 rounded-lg bg-blue-100 text-blue-700 flex items-center justify-center shrink-0">
          <LifeBuoy className="w-4 h-4" />
        </div>
        <p className="text-xs sm:text-sm text-slate-700 leading-relaxed">
          {waHref ? (
            <>
              {isGateway
                ? 'Dificuldade para integrar seu gateway de pagamento? Entre em contato com nosso suporte pelo WhatsApp: '
                : 'Dificuldade para integrar seu painel externo? Entre em contato com nosso suporte pelo WhatsApp: '}
              <strong className="font-semibold text-slate-900 whitespace-nowrap">
                {info.whatsappFormatted || `+${info.whatsappDigits}`}
              </strong>
            </>
          ) : isGateway ? (
            'Dificuldade para integrar seu gateway de pagamento? Assista ao vídeo tutorial de configuração.'
          ) : (
            'Dificuldade para integrar seu painel externo? Assista ao vídeo tutorial de configuração.'
          )}
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2 shrink-0 pl-11 md:pl-0">
        {waHref && (
          <a
            href={waHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors whitespace-nowrap"
          >
            <MessageCircle className="w-3.5 h-3.5 shrink-0" />
            Chamar no WhatsApp
          </a>
        )}
        {tutorialHref && (
          <a
            href={tutorialHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-blue-800 bg-white border border-blue-200 hover:bg-blue-100/70 rounded-lg transition-colors whitespace-nowrap"
          >
            <PlayCircle className="w-3.5 h-3.5 shrink-0" />
            Assistir Tutorial
          </a>
        )}
      </div>
    </div>
  );
}
