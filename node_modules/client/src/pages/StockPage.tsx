import { useMemo, useState } from 'react';
import { referentialApi, stockApi } from '../services/endpoints';
import { useAsync } from '../hooks/useAsync';
import { Badge, Card, ErrorMessage, Modal, PageHeader, Spinner, observationTone } from '../components/ui';
import { DataTable, type Column } from '../components/DataTable';
import { Qty } from '../components/Qty';
import type { StockRow } from '../types';
import { formatDate, formatPercent } from '../utils/format';

export function StockPage() {
  const [search, setSearch] = useState('');
  const [depotId, setDepotId] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [familyId, setFamilyId] = useState('');
  const [group, setGroup] = useState<'article' | 'full'>('article');
  const [selectedArticle, setSelectedArticle] = useState<number | null>(null);
  // const [selectedThreshold, setSelectedThreshold] = useState<ThresholdRow | null>(null);

  const depots = useAsync(() => stockApi.depots(), [], { label: 'Dépôts' });
  const categories = useAsync(() => stockApi.categories(), [], { label: 'Catégories' });
  const families = useAsync(() => referentialApi.families(), [], { label: 'Familles' });

  // Familles proposées : celles de la catégorie choisie, sinon toutes.
  const familyOptions = useMemo(() => {
    const all = families.data ?? [];
    if (!categoryId) return all;
    return all.filter((f) => f.categoryId === Number(categoryId));
  }, [families.data, categoryId]);

  function handleCategoryChange(value: string) {
    setCategoryId(value);
    if (!value) return;
    const fam = (families.data ?? []).find((f) => f.id === Number(familyId));
    if (fam && fam.categoryId !== Number(value)) setFamilyId('');
  }

  const rows = useAsync(
    () =>
      stockApi.rows({
        group,
        search: search || undefined,
        depotId: depotId ? Number(depotId) : undefined,
        categoryId: categoryId ? Number(categoryId) : undefined,
        familyId: familyId ? Number(familyId) : undefined,
      }),
    [group, search, depotId, categoryId, familyId],
  );

  // Nombre d'articles distincts dans le stock affiche (les lignes "full"
  // repetent un meme article par lot / depot / emplacement).
  const articleCount = new Set((rows.data ?? []).map((r) => r.articleId)).size;

  async function handleExport() {
    // L'export détaille toujours par lot / dépôt / emplacement, même si l'écran
    // est en regroupement « Par article ». Même endpoint et mêmes filtres.
    const data = await stockApi.rows({
      group: 'full',
      search: search || undefined,
      depotId: depotId ? Number(depotId) : undefined,
      categoryId: categoryId ? Number(categoryId) : undefined,
      familyId: familyId ? Number(familyId) : undefined,
    });
    if (data.length === 0) return;

    const pad2 = (n: number) => String(n).padStart(2, '0');
    const toDate = (value: string | null | undefined) => {
      if (!value) return null;
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? null : d;
    };
    const time = (value: string | null | undefined) => {
      if (!value) return Number.POSITIVE_INFINITY;
      const t = new Date(value).getTime();
      return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
    };
    const cmp = (a: string | null | undefined, b: string | null | undefined) =>
      (a ?? '').localeCompare(b ?? '', 'fr', { sensitivity: 'base' });

    const now = new Date();
    const stamp = `${pad2(now.getDate())}/${pad2(now.getMonth() + 1)}/${now.getFullYear()} ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const isExpired = (value: string | null | undefined) => {
      if (!value) return false;
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return false;
      return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() < today;
    };

    const filterParts: string[] = [];
    const depotLabel = depots.data?.find((d) => String(d.id) === depotId)?.label;
    const categoryLabel = categories.data?.find((c) => String(c.id) === categoryId)?.label;
    const familyLabel = families.data?.find((f) => String(f.id) === familyId)?.label;
    if (depotLabel) filterParts.push(`Dépôt : ${depotLabel}`);
    if (categoryLabel) filterParts.push(`Catégorie : ${categoryLabel}`);
    if (familyLabel) filterParts.push(`Famille : ${familyLabel}`);
    if (search.trim()) filterParts.push(`Recherche : ${search.trim()}`);
    const filters = filterParts.length > 0 ? filterParts.join(' · ') : 'Aucun filtre';

    const sorted = [...data].sort(
      (a, b) =>
        cmp(a.category, b.category) ||
        cmp(a.family, b.family) ||
        cmp(a.articleCode, b.articleCode) ||
        cmp(a.unit, b.unit) ||
        cmp(a.depot, b.depot) ||
        cmp(a.location, b.location) ||
        cmp(a.lot, b.lot) ||
        time(a.expiryDate) - time(b.expiryDate),
    );

    const unitTotals = new Map<string, { quantity: number; reserved: number; free: number }>();
    for (const row of data) {
      const unit = row.unit ?? '';
      const totals = unitTotals.get(unit) ?? { quantity: 0, reserved: 0, free: 0 };
      totals.quantity += row.quantity;
      totals.reserved += row.reservedQuantity;
      totals.free += row.freeQuantity;
      unitTotals.set(unit, totals);
    }

    const exceljs = await import('exceljs');
    const ExcelJS = ('Workbook' in exceljs
      ? exceljs
      : (exceljs as unknown as { default: typeof exceljs }).default) as typeof import('exceljs');
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('État de stock');

    const widths = [11, 44, 18, 18, 14, 14, 14, 13, 8, 13, 11, 10, 13, 11];
    widths.forEach((width, index) => {
      sheet.getColumn(index + 1).width = width;
    });

    sheet.views = [{ state: 'frozen', xSplit: 1, ySplit: 6, zoomScale: 100 }];
    sheet.pageSetup = {
      paperSize: 9,
      orientation: 'landscape',
      fitToPage: true,
      fitToWidth: 1,
      fitToHeight: 0,
      printTitlesRow: '6:6',
      horizontalCentered: true,
      margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 },
    };

    const black = 'FF000000';
    const red = 'FFC8102E';
    const lightRed = 'FFFDE8E8';
    const gray = 'FFD9D9D9';
    const thinBorder = { style: 'thin' as const, color: { argb: gray } };
    const borderTop = { style: 'medium' as const, color: { argb: black } };
    const thinBorders = { top: thinBorder, left: thinBorder, bottom: thinBorder, right: thinBorder };
    const blackFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: black } };
    const redFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: red } };
    const lightRedFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: lightRed } };

    sheet.mergeCells('A1:N1');
    const title = sheet.getCell('A1');
    title.value = 'ÉTAT DE STOCK — GDTrading';
    title.font = { bold: true, size: 16, color: { argb: 'FFFFFFFF' } };
    title.fill = blackFill;
    title.alignment = { horizontal: 'center', vertical: 'middle' };
    sheet.getRow(1).height = 28;

    const meta = (row: number, label: string, value: string | number) => {
      sheet.getCell(row, 1).value = label;
      sheet.getCell(row, 1).font = { bold: true };
      sheet.mergeCells(row, 2, row, 14);
      sheet.getCell(row, 2).value = value;
      sheet.getCell(row, 2).alignment = { horizontal: 'left', vertical: 'middle' };
    };
    meta(2, "Date d'export", stamp);
    meta(3, 'Filtres', filters);
    meta(4, 'Lignes exportées', data.length);

    const headers = [
      'Code',
      'Désignation',
      'Catégorie',
      'Famille',
      'Dépôt',
      'Emplacement',
      'Lot',
      'Péremption',
      'Unité',
      'Quantité',
      'Réservé',
      '% réservé',
      'Stock libre',
      'Statut',
    ];
    const headerRow = sheet.getRow(6);
    headerRow.values = headers;
    headerRow.height = 24;
    for (let c = 1; c <= headers.length; c += 1) {
      const cell = headerRow.getCell(c);
      cell.fill = blackFill;
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: false };
      cell.border = thinBorders;
    }

    let rowIndex = 7;
    let index = 0;
    while (index < sorted.length) {
      const key = `${sorted[index].articleCode}|${sorted[index].unit ?? ''}`;
      const group: StockRow[] = [];
      while (index < sorted.length && `${sorted[index].articleCode}|${sorted[index].unit ?? ''}` === key) {
        group.push(sorted[index]);
        index += 1;
      }

      for (const row of group) {
        const excelRow = sheet.getRow(rowIndex);
        excelRow.values = [
          row.articleCode,
          row.designation,
          row.category ?? null,
          row.family ?? null,
          row.depot ?? null,
          row.location ?? null,
          row.lot ?? null,
          toDate(row.expiryDate),
          row.unit ?? null,
          row.quantity,
          row.reservedQuantity,
          row.reservedPercent,
          row.freeQuantity,
          isExpired(row.expiryDate) ? 'Périmé' : null,
        ];
        for (let c = 1; c <= 14; c += 1) {
          const cell = excelRow.getCell(c);
          cell.border = thinBorders;
          cell.alignment = {
            horizontal: c === 9 ? 'center' : c >= 10 && c <= 13 ? 'right' : 'left',
            vertical: 'middle',
            wrapText: false,
          };
        }
        excelRow.getCell(8).numFmt = 'dd/mm/yyyy';
        for (const c of [10, 11, 13]) {
          excelRow.getCell(c).numFmt = '#,##0.###';
        }
        excelRow.getCell(12).numFmt = '0.0"%"';
        if (isExpired(row.expiryDate)) {
          const status = excelRow.getCell(14);
          status.fill = redFill;
          status.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        }
        rowIndex += 1;
      }

      const totals = group.reduce(
        (acc, row) => ({
          quantity: acc.quantity + row.quantity,
          reserved: acc.reserved + row.reservedQuantity,
          free: acc.free + row.freeQuantity,
        }),
        { quantity: 0, reserved: 0, free: 0 },
      );
      const first = group[0];
      const totalRow = sheet.getRow(rowIndex);
      totalRow.getCell(10).value = totals.quantity;
      totalRow.getCell(11).value = totals.reserved;
      totalRow.getCell(13).value = totals.free;
      sheet.mergeCells(rowIndex, 1, rowIndex, 9);
      const totalLabel = sheet.getCell(rowIndex, 1);
      totalLabel.value = `TOTAL ${first.articleCode} — ${first.designation}`;
      totalLabel.font = { bold: true };
      totalLabel.fill = lightRedFill;
      totalLabel.border = { top: borderTop, left: thinBorder, bottom: thinBorder, right: thinBorder };
      totalLabel.alignment = { horizontal: 'right', vertical: 'middle', wrapText: false };
      for (let c = 10; c <= 14; c += 1) {
        const cell = totalRow.getCell(c);
        cell.fill = lightRedFill;
        cell.font = { bold: true };
        cell.border = { top: borderTop, left: thinBorder, bottom: thinBorder, right: thinBorder };
        cell.alignment = {
          horizontal: c <= 13 ? 'right' : 'left',
          vertical: 'middle',
          wrapText: false,
        };
      }
      totalRow.getCell(10).numFmt = '#,##0.###';
      totalRow.getCell(11).numFmt = '#,##0.###';
      totalRow.getCell(13).numFmt = '#,##0.###';
      totalRow.height = 20;
      rowIndex += 1;
    }

    rowIndex += 1;

    sheet.mergeCells(rowIndex, 10, rowIndex, 13);
    const totalsTitle = sheet.getCell(rowIndex, 10);
    totalsTitle.value = 'TOTAUX PAR UNITÉ';
    totalsTitle.font = { bold: true, size: 12 };
    totalsTitle.alignment = { horizontal: 'left', vertical: 'middle' };
    rowIndex += 1;

    const unitHeader = sheet.getRow(rowIndex);
    unitHeader.getCell(10).value = 'Unité';
    unitHeader.getCell(11).value = 'Quantité';
    unitHeader.getCell(12).value = 'Réservé';
    unitHeader.getCell(13).value = 'Stock libre';
    for (let c = 10; c <= 13; c += 1) {
      const cell = unitHeader.getCell(c);
      cell.fill = blackFill;
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.alignment = { horizontal: 'center', vertical: 'middle', wrapText: false };
      cell.border = thinBorders;
    }
    unitHeader.height = 22;
    rowIndex += 1;

    for (const [unit, totals] of [...unitTotals.entries()].sort((a, b) => cmp(a[0], b[0]))) {
      const unitRow = sheet.getRow(rowIndex);
      unitRow.getCell(10).value = unit;
      unitRow.getCell(11).value = totals.quantity;
      unitRow.getCell(12).value = totals.reserved;
      unitRow.getCell(13).value = totals.free;
      for (let c = 10; c <= 13; c += 1) {
        const cell = unitRow.getCell(c);
        cell.border = thinBorders;
        cell.alignment = {
          horizontal: c === 10 ? 'center' : 'right',
          vertical: 'middle',
          wrapText: false,
        };
      }
      unitRow.getCell(11).numFmt = '#,##0.###';
      unitRow.getCell(12).numFmt = '#,##0.###';
      unitRow.getCell(13).numFmt = '#,##0.###';
      rowIndex += 1;
    }

    const buffer = await workbook.xlsx.writeBuffer();
    const blob = new Blob([buffer as BlobPart], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `etat-stock-${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}.xlsx`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  const columns: Column<StockRow>[] = [
    { key: 'articleCode', header: 'Code' },
    { key: 'designation', header: 'Désignation' },
    { key: 'category', header: 'Catégorie' },
    { key: 'family', header: 'Famille' },
    ...(group === 'full'
      ? ([
          { key: 'depot', header: 'Dépôt' },
          { key: 'location', header: 'Emplacement' },
          { key: 'lot', header: 'Lot' },
          { key: 'expiryDate', header: 'Péremption', render: (r) => formatDate(r.expiryDate) },
        ] as Column<StockRow>[])
      : []),
    { key: 'unit', header: 'Unité de mesure' },
    { key: 'quantity', header: 'Quantité', align: 'right', render: (r) => <Qty value={r.quantity} /> },
    {
      key: 'reservedQuantity',
      header: 'Déjà réservé',
      align: 'right',
      render: (r) =>
        r.reservedQuantity > 0 ? (
          <span className="reserved-cell">
            <Qty value={r.reservedQuantity} />
            <span className="muted"> ({formatPercent(r.reservedPercent)})</span>
          </span>
        ) : (
          <span className="muted">—</span>
        ),
    },
    {
      key: 'freeQuantity',
      header: 'Stock libre',
      align: 'right',
      render: (r) => <Qty value={r.freeQuantity} />,
    },
  ];

  return (
    <>
      <PageHeader
        title="État de stock"
        subtitle="Stock disponible calculé depuis les mouvements actifs"
        actions={
          <button
            type="button"
            className="btn"
            onClick={handleExport}
            disabled={!rows.data || rows.data.length === 0}
            title="Exporter les lignes affichées au format Excel"
          >
            Exporter Excel
          </button>
        }
      />

      <Card>
        <div className="filters">
          <input
            placeholder="Rechercher (code ou désignation)"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select value={depotId} onChange={(e) => setDepotId(e.target.value)}>
            <option value="">Tous les dépôts</option>
            {depots.data?.map((d) => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </select>
          <select value={categoryId} onChange={(e) => handleCategoryChange(e.target.value)}>
            <option value="">Toutes les catégories</option>
            {categories.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label}
              </option>
            ))}
          </select>
          <select value={familyId} onChange={(e) => setFamilyId(e.target.value)}>
            <option value="">Toutes les familles</option>
            {familyOptions.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
          <select value={group} onChange={(e) => setGroup(e.target.value as 'article' | 'full')}>
            <option value="article">Par article</option>
            <option value="full">Par article / lot / dépôt</option>
          </select>
        </div>
      </Card>

      <Card>
        {rows.data ? (
          <div className="stock-summary">
            <span className="stock-summary-value">{articleCount}</span>
            <span className="stock-summary-label">
              {articleCount > 1 ? 'articles en stock' : 'article en stock'}
            </span>
            {group === 'full' ? (
              <span className="stock-summary-detail">
                {rows.data.length} ligne{rows.data.length > 1 ? 's' : ''} détaillée{rows.data.length > 1 ? 's' : ''}
              </span>
            ) : null}
          </div>
        ) : null}
        {rows.error ? <ErrorMessage message={rows.error} /> : null}
        {rows.loading && !rows.data ? (
          <Spinner />
        ) : (
          <DataTable
            columns={columns}
            rows={rows.data ?? []}
            rowKey={(r, i) => `${r.articleId}-${r.lot ?? ''}-${r.depot ?? ''}-${i}`}
            onRowClick={(r) => setSelectedArticle(r.articleId)}
            empty="Aucun stock à afficher."
          />
        )}
      </Card>

      {/* Masqué temporairement jusqu'à nouvel ordre
      <ThresholdsCard
        search={search}
        categoryLabel={selectedCategoryLabel}
        onSelect={setSelectedThreshold}
      />
      */}

      {selectedArticle !== null ? (
        <ArticleStockDetail articleId={selectedArticle} onClose={() => setSelectedArticle(null)} />
      ) : null}

      {/* {selectedThreshold !== null ? (
        <ThresholdDetail row={selectedThreshold} onClose={() => setSelectedThreshold(null)} />
      ) : null} */}
    </>
  );
}

function ArticleStockDetail({ articleId, onClose }: { articleId: number; onClose: () => void }) {
  const detail = useAsync(() => stockApi.article(articleId), [articleId]);

  // Totaux des promesses : le detail par lot/emplacement n additionne pas lui-meme.
  const totaux = (detail.data?.lignes ?? []).reduce(
    (a, l) => ({
      reserved: a.reserved + (l.reservedQuantity ?? 0),
      free: a.free + (l.freeQuantity ?? l.quantity),
    }),
    { reserved: 0, free: 0 },
  );
  const reservedPct = detail.data?.stockDisponible
    ? (totaux.reserved / detail.data.stockDisponible) * 100
    : 0;

  return (
    <Modal title="Détail du stock" onClose={onClose}>
      {detail.error ? <ErrorMessage message={detail.error} /> : null}
      {detail.loading && !detail.data ? (
        <Spinner />
      ) : detail.data ? (
        <>
          <div className="detail-summary">
            <div>
              <span className="muted">Stock disponible</span>
              <strong><Qty value={detail.data.stockDisponible} /></strong>
            </div>
            <div>
              <span className="muted">Déjà réservé</span>
              <strong>
                <Qty value={totaux.reserved} />
                {totaux.reserved > 0 ? (
                  <span className="muted"> ({formatPercent(reservedPct)})</span>
                ) : null}
              </strong>
            </div>
            <div>
              <span className="muted">Stock libre</span>
              <strong><Qty value={totaux.free} /></strong>
            </div>
            <div>
              <span className="muted">Encours (commandes)</span>
              <strong><Qty value={detail.data.encours} /></strong>
            </div>
            <div>
              <span className="muted">Stock virtuel</span>
              <strong><Qty value={detail.data.stockVirtuel} /></strong>
            </div>
            <div>
              <span className="muted">Observation</span>
              <Badge tone={observationTone[detail.data.seuils.observation] ?? 'neutral'}>
                {detail.data.seuils.observation}
              </Badge>
            </div>
          </div>
          <DataTable
            columns={[
              { key: 'depot', header: 'Dépôt' },
              { key: 'location', header: 'Emplacement' },
              { key: 'lot', header: 'Lot' },
              { key: 'expiryDate', header: 'Péremption', render: (r) => formatDate(r.expiryDate) },
              { key: 'unit', header: 'Unité de mesure' },
              { key: 'quantity', header: 'Quantité', align: 'right', render: (r) => <Qty value={r.quantity} /> },
              {
                key: 'reservedQuantity',
                header: 'Déjà réservé',
                align: 'right',
                render: (r) =>
                  r.reservedQuantity > 0 ? (
                    <span className="reserved-cell">
                      <Qty value={r.reservedQuantity} />
                      <span className="muted"> ({formatPercent(r.reservedPercent)})</span>
                    </span>
                  ) : (
                    <span className="muted">—</span>
                  ),
              },
              {
                key: 'freeQuantity',
                header: 'Stock libre',
                align: 'right',
                render: (r) => <Qty value={r.freeQuantity} />,
              },
            ]}
            rows={detail.data.lignes}
            rowKey={(r, i) => `${r.lot ?? ''}-${r.depot ?? ''}-${i}`}
            empty="Aucune ligne de stock."
          />
        </>
      ) : null}
    </Modal>
  );
}
