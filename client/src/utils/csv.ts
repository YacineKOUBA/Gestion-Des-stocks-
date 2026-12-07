export type CsvValue = string | number | null | undefined;

/**
 * Echappe une cellule CSV (separateur point-virgule, convention Excel FR).
 * Les guillemets sont doubles et la cellule est entouree de guillemets des
 * qu'elle contient le separateur, un guillemet ou un saut de ligne.
 */
function escapeCell(value: CsvValue): string {
  const text = value === null || value === undefined ? '' : String(value);
  return /[";\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Force le point decimal francais pour qu'Excel FR reconnaisse les nombres. */
export function csvNumber(value: number | null | undefined, digits = 3): string {
  if (value === null || value === undefined || Number.isNaN(value)) return '';
  return value.toLocaleString('fr-FR', {
    useGrouping: false,
    minimumFractionDigits: 0,
    maximumFractionDigits: digits,
  });
}

/**
 * Telecharge un CSV en UTF-8 avec BOM (accents corrects dans Excel).
 * Le fichier est separe par des points-virgules et se nomme `filename`.
 * Les lignes vides passees dans `rows` servent de separateurs de blocs.
 */
export function downloadCsv(filename: string, rows: CsvValue[][]): void {
  const lines = rows.map((line) => line.map(escapeCell).join(';'));
  const content = `\uFEFF${lines.join('\r\n')}\r\n`;
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
