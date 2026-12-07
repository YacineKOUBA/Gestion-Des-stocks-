import { useMemo, useState } from 'react';
import { referentialApi, stockApi } from '../services/endpoints';
import { useAsync } from '../hooks/useAsync';
import { Badge, Card, ErrorMessage, Modal, PageHeader, Spinner, observationTone } from '../components/ui';
import { DataTable, type Column } from '../components/DataTable';
import { Qty } from '../components/Qty';
import type { StockRow } from '../types';
import { formatDate, formatPercent } from '../utils/format';
import { csvNumber, downloadCsv } from '../utils/csv';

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

  function handleExport() {
    const data = rows.data ?? [];
    if (data.length === 0) return;

    const pad2 = (n: number) => String(n).padStart(2, '0');
    const csvDate = (value: string | null | undefined) => {
      if (!value) return '';
      const d = new Date(value);
      if (Number.isNaN(d.getTime())) return '';
      return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()}`;
    };
    const safeText = (value: string | null | undefined) => {
      const text = value ?? '';
      return /^[=+\-@]/.test(text) ? `'${text}` : text;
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

    const output: string[][] = [
      ['ÉTAT DE STOCK — GDTrading'],
      [`Date d'export : ${stamp}`],
      [`Filtres : ${filters}`],
      [`Lignes exportées : ${data.length}`],
      [],
      [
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
      ],
    ];

    let index = 0;
    while (index < sorted.length) {
      const key = `${sorted[index].articleCode}|${sorted[index].unit ?? ''}`;
      const group: StockRow[] = [];
      while (index < sorted.length && `${sorted[index].articleCode}|${sorted[index].unit ?? ''}` === key) {
        group.push(sorted[index]);
        index += 1;
      }

      for (const row of group) {
        output.push([
          safeText(row.articleCode),
          safeText(row.designation),
          safeText(row.category),
          safeText(row.family),
          safeText(row.depot),
          safeText(row.location),
          safeText(row.lot),
          csvDate(row.expiryDate),
          safeText(row.unit),
          csvNumber(row.quantity),
          csvNumber(row.reservedQuantity),
          csvNumber(row.reservedPercent),
          csvNumber(row.freeQuantity),
          isExpired(row.expiryDate) ? 'Périmé' : '',
        ]);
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
      output.push([
        '',
        safeText(`TOTAL ${first.articleCode} — ${first.designation}`),
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        csvNumber(totals.quantity),
        csvNumber(totals.reserved),
        '',
        csvNumber(totals.free),
        '',
      ]);
      output.push([]);
    }

    const unitTotals = new Map<string, { quantity: number; reserved: number; free: number }>();
    for (const row of data) {
      const unit = row.unit ?? '';
      const totals = unitTotals.get(unit) ?? { quantity: 0, reserved: 0, free: 0 };
      totals.quantity += row.quantity;
      totals.reserved += row.reservedQuantity;
      totals.free += row.freeQuantity;
      unitTotals.set(unit, totals);
    }

    output.push(['TOTAUX PAR UNITÉ']);
    output.push(['Unité', 'Quantité', 'Réservé', 'Stock libre']);
    for (const [unit, totals] of [...unitTotals.entries()].sort((a, b) => cmp(a[0], b[0]))) {
      output.push([
        safeText(unit),
        csvNumber(totals.quantity),
        csvNumber(totals.reserved),
        csvNumber(totals.free),
      ]);
    }

    downloadCsv(`etat-stock-${new Date().toISOString().slice(0, 10)}.csv`, output);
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
            title="Exporter les lignes affichées au format CSV"
          >
            Exporter CSV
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
