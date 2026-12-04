import crypto from 'node:crypto';
import QRCode from 'qrcode';
import type { PixProvider } from './types.ts';

function tlv(id: string, value: string): string {
  const len = String(Buffer.byteLength(value, 'utf8')).padStart(2, '0');
  return `${id}${len}${value}`;
}

function crc16Ccitt(payload: string): string {
  let crc = 0xffff;
  for (let i = 0; i < payload.length; i += 1) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

export function buildPixBrCode(params: {
  txid: string;
  amountCents: number;
  merchantName: string;
  provider: PixProvider;
  pixKey?: string;
}): string {
  const amountStr = (params.amountCents / 100).toFixed(2);
  const merchantClean = params.merchantName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9 ]/g, '')
    .slice(0, 25) || 'PAINELSYNC';

  const pixKey = (params.pixKey || '').trim() || `pix+${params.provider.toLowerCase()}@painelsync.br`;
  const merchantAccountInfo = tlv('00', 'br.gov.bcb.pix') + tlv('01', pixKey.slice(0, 77));
  const additionalData = tlv('05', params.txid.slice(0, 25));

  const payloadWithoutCrc =
    tlv('00', '01') +
    tlv('01', '12') +
    tlv('26', merchantAccountInfo) +
    tlv('52', '0000') +
    tlv('53', '986') +
    tlv('54', amountStr) +
    tlv('58', 'BR') +
    tlv('59', merchantClean) +
    tlv('60', 'SAO PAULO') +
    tlv('62', additionalData) +
    '6304';

  const crc = crc16Ccitt(payloadWithoutCrc);
  return `${payloadWithoutCrc}${crc}`;
}

export async function generatePixQrDataUrl(brCode: string): Promise<string> {
  return QRCode.toDataURL(brCode, {
    width: 280,
    margin: 2,
    color: {
      dark: '#0F172A',
      light: '#FFFFFF',
    },
  });
}

export function generateTxId(prefix = 'PS'): string {
  return `${prefix}${crypto.randomBytes(10).toString('hex').toUpperCase()}`.slice(0, 25);
}

export const PIX_PROVIDER_META: Record<
  PixProvider,
  { name: string; description: string }
> = {
  MERCADO_PAGO: {
    name: 'Mercado Pago',
    description: 'API Checkout Transparente Pix com confirmação instantânea.',
  },
  ASAAS: {
    name: 'Asaas',
    description: 'Cobranças Pix recorrentes e webhooks de liquidação.',
  },
  EFI_GERENCIANET: {
    name: 'Efí (Gerencianet)',
    description: 'API Pix Bacen com suporte a certificado mTLS e Pix imediato.',
  },
  PAGSEGURO: {
    name: 'PagSeguro / PagBank',
    description: 'Gateway Pix PagBank com QR Code dinâmico.',
  },
  PAGBANK: {
    name: 'PagBank (OAuth Zero-Config)',
    description: 'Conexão direta 1-clique via OAuth com renovação automática.',
  },
  OPENPIX: {
    name: 'OpenPix / Woovi',
    description: 'Infraestrutura Pix B2B com conciliação em tempo real.',
  },
  STRIPE_PIX: {
    name: 'Stripe Pix',
    description: 'PaymentIntents com método Pix habilitado para BRL.',
  },
  PUSHINPAY: {
    name: 'PushinPay',
    description: 'Gateway Pix de alta velocidade com webhook simplificado.',
  },
  CUSTOM_API: {
    name: 'API Customizada (Universal)',
    description: 'Conecte qualquer gateway Pix próprio ou de terceiros via URL REST e mapeamento JSON.',
  },
};
