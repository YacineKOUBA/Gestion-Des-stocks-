export function formatNumber(value: number | string | null | undefined, digits = 3): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = typeof value === 'string' ? Number(value) : value;
  if (Number.isNaN(n)) return String(value);
  return n.toLocaleString('fr-FR', { minimumFractionDigits: 0, maximumFractionDigits: digits });
}

export function formatMoney(value: number | string | null | undefined, currency: string | null | undefined = 'DZD'): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = typeof value === 'string' ? Number(value) : value;
  if (Number.isNaN(n)) return String(value);
  const code = currency ?? 'DZD';
  try {
    return n.toLocaleString('fr-FR', {
      style: 'currency',
      currency: code,
      currencyDisplay: 'narrowSymbol',
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    });
  } catch {
    return `${n.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 4 })} ${code}`;
  }
}

export function formatPercent(value: number | string | null | undefined, digits = 1): string {
  if (value === null || value === undefined || value === '') return '—';
  const n = typeof value === 'string' ? Number(value) : value;
  if (Number.isNaN(n)) return String(value);
  return `${formatNumber(n, digits)} %`;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export function formatDate(value: string | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/**
 * Date d'exploitation du mouvement + heure REELLE de sa saisie.
 * `movementDate` est stockee en DATE (sans heure) : son heure est toujours minuit,
 * soit 01:00 a l'ecran en UTC+1. L'instant de creation (`createdAt`) porte la vraie
 * heure ; on l'utilise uniquement pour l'heure, la date reste celle du mouvement.
 */
export function formatMovementDateTime(
  movementDate: string | null | undefined,
  createdAt: string | null | undefined,
): string {
  const date = formatDate(movementDate);
  if (date === '—' || !createdAt) return date;
  const d = new Date(createdAt);
  if (Number.isNaN(d.getTime())) return date;
  return `${date} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function todayInput(): string {
  return new Date().toISOString().slice(0, 10);
}

export function toNumberOrNull(value: string): number | null {
  if (value.trim() === '') return null;
  const n = Number(value);
  return Number.isNaN(n) ? null : n;
}

