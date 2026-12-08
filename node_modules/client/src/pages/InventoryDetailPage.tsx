import { useState, useRef, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { inventoriesApi, articlesApi, lotsApi } from '../services/endpoints';
import { useAuth } from '../context/AuthContext';
import { errorMessage, useAsync } from '../hooks/useAsync';
import { Badge, Card, ErrorMessage, Field, Modal, PageHeader, SearchSelect, Spinner } from '../components/ui';
import { DataTable, type Column } from '../components/DataTable';
import { OverlapConfirm } from '../components/OverlapConfirm';
import { overlapConfirmation } from '../services/api';
import { Qty } from '../components/Qty';
import type { InventoryDecision, InventoryLine, ReservationOverlapConfirmation } from '../types';
import { formatDateTime } from '../utils/format';

export function InventoryDetailPage() {
  const { id = '' } = useParams();
  const { can } = useAuth();
  const navigate = useNavigate();
  const detail = useAsync(() => inventoriesApi.get(id), [id]);
  const [countTarget, setCountTarget] = useState<InventoryLine | null>(null);
  const [validating, setValidating] = useState<InventoryLine | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [lineSearch, setLineSearch] = useState('');

  async function handlePopulate() {
    if (!detail.data?.depotId) {
      window.alert("Aucun dépôt associé à cette campagne.");
      return;
    }
    try {
      await inventoriesApi.populate(id, detail.data.depotId);
      detail.reload();
    } catch (err) {
      window.alert(errorMessage(err, 'Population impossible'));
    }
  }

  async function handleClose() {
    if (!window.confirm('Clôturer cette campagne ?')) return;
    try {
      await inventoriesApi.close(id);
      detail.reload();
    } catch (err) {
      window.alert(errorMessage(err, 'Clôture impossible'));
    }
  }

  async function handleDelete() {
    if (
      !window.confirm(
        `Supprimer définitivement l'inventaire ${detail.data?.code ?? id} ?\nToutes ses lignes de comptage seront supprimées.`,
      )
    )
      return;
    setDeleting(true);
    try {
      await inventoriesApi.delete(id);
      navigate('/inventaires');
    } catch (err) {
      window.alert(errorMessage(err, 'Suppression impossible'));
    } finally {
      setDeleting(false);
    }
  }

  const isOpen = detail.data?.status === 'OUVERTE';

  const columns: Column<InventoryLine>[] = [
    { key: 'article', header: 'Article', render: (l) => (l.article ? `${l.article.code} — ${l.article.designation}` : '—') },
    { key: 'lot', header: 'Lot', render: (l) => l.lot?.lotNumber ?? '—' },
    { key: 'location', header: 'Emplacement', render: (l) => l.location?.label ?? '—' },
    { key: 'qtyTheoretical', header: 'Théorique', align: 'right', render: (l) => <Qty value={l.qtyTheoretical} /> },
    { key: 'qtyCounted', header: 'Compté', align: 'right', render: (l) => (l.qtyCounted ? <Qty value={l.qtyCounted} /> : '—') },
    {
      key: 'variance',
      header: 'Écart',
      align: 'right',
      render: (l) =>
        l.variance ? (
          <span className={Number(l.variance) < 0 ? 'qty-out' : 'qty-in'}>
            <Qty value={l.variance} />
          </span>
        ) : (
          '—'
        ),
    },
    { key: 'status', header: 'Statut', render: (l) => <Badge tone={lineTone(l.status)}>{l.status}</Badge> },
    {
      key: 'actions',
      header: 'Actions',
      render: (l) =>
        l.status !== 'VALIDE' && l.status !== 'REFUSE' ? (
          <div className="row-actions">
            {isOpen && can('inventory:count') ? (
              <button type="button" className="btn btn-small" onClick={() => setCountTarget(l)}>
                Compter
              </button>
            ) : null}
            {can('inventory:decide') ? (
              <button type="button" className="btn btn-small" onClick={() => setValidating(l)}>
                Valider
              </button>
            ) : null}
          </div>
        ) : null,
    },
  ];

  if (detail.loading && !detail.data) return <Spinner />;
  if (detail.error) return <ErrorMessage message={detail.error} />;
  if (!detail.data) return null;

  const search = lineSearch.trim().toLowerCase();
  const filteredLines = search
    ? detail.data.lines.filter(
        (l) =>
          (l.article?.designation ?? '').toLowerCase().includes(search) ||
          (l.lot?.lotNumber ?? '').toLowerCase().includes(search),
      )
    : detail.data.lines;

  return (
    <>
      <PageHeader
        title={`Inventaire ${detail.data.code}`}
        subtitle={detail.data.title ?? undefined}
        actions={
          <div className="row-actions">
            <Link to="/inventaires" className="btn">
              Retour
            </Link>
            {can('inventory:write') ? (
              <button type="button" className="btn" onClick={() => setRenaming(true)}>
                Renommer
              </button>
            ) : null}
            {can('inventory:write') && isOpen ? (
              <button type="button" className="btn" onClick={handlePopulate}>
                Générer les lignes
              </button>
            ) : null}
            {can('inventory:decide') && isOpen ? (
              <button type="button" className="btn btn-primary" onClick={handleClose}>
                Clôturer
              </button>
            ) : null}
            {can('inventory:write') && isOpen ? (
              <button type="button" className="btn btn-danger" onClick={handleDelete} disabled={deleting}>
                {deleting ? 'Suppression…' : 'Supprimer'}
              </button>
            ) : null}
          </div>
        }
      />

      <Card>
        <div className="detail-summary">
          <div>
            <span className="muted">Dépôt</span>
            <strong>{detail.data.depot?.label ?? '—'}</strong>
          </div>
          <div>
            <span className="muted">Statut</span>
            <Badge tone={isOpen ? 'orange' : 'green'}>{detail.data.status}</Badge>
          </div>
          <div>
            <span className="muted">Ouvert le</span>
            <strong>{formatDateTime(detail.data.openedAt)}</strong>
          </div>
          <div>
            <span className="muted">Clôturé le</span>
            <strong>{detail.data.closedAt ? formatDateTime(detail.data.closedAt) : '—'}</strong>
          </div>
        </div>
      </Card>

      <Card title={`Lignes (${detail.data.lines.length})`}>
        {detail.data.lines.length > 0 ? (
          <div className="inventory-line-search">
            <input
              type="search"
              value={lineSearch}
              onChange={(event) => setLineSearch(event.target.value)}
              placeholder="Rechercher par désignation ou n° de lot…"
              aria-label="Rechercher une ligne par désignation d'article ou numéro de lot"
            />
            <span className="muted">
              {filteredLines.length} / {detail.data.lines.length} ligne(s)
            </span>
          </div>
        ) : null}
        <DataTable
          columns={columns}
          rows={filteredLines}
          rowKey={(l) => l.id}
          empty={search ? 'Aucune ligne ne correspond à la recherche.' : 'Aucune ligne.'}
        />
      </Card>

      {countTarget ? (
        <CountModal
          inventoryId={id}
          line={countTarget}
          onClose={() => setCountTarget(null)}
          onSaved={() => {
            setCountTarget(null);
            detail.reload();
          }}
        />
      ) : null}

      {validating ? (
        <ValidateModal
          inventoryId={id}
          line={validating}
          onClose={() => setValidating(null)}
          onSaved={() => {
            setValidating(null);
            detail.reload();
          }}
        />
      ) : null}

      {renaming ? (
        <RenameModal
          inventoryId={id}
          title={detail.data.title}
          onClose={() => setRenaming(false)}
          onSaved={() => {
            setRenaming(false);
            detail.reload();
          }}
        />
      ) : null}
    </>
  );
}

function RenameModal({
  inventoryId,
  title,
  onClose,
  onSaved,
}: {
  inventoryId: string;
  title: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [value, setValue] = useState(title ?? '');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await inventoriesApi.rename(inventoryId, value.trim() || null);
      onSaved();
    } catch (err) {
      setError(errorMessage(err, 'Renommage impossible'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal title="Renommer l'inventaire" onClose={onClose}>
      <form onSubmit={handleSubmit} className="form-grid">
        <ErrorMessage message={error} />
        <Field label="Nom de l'inventaire" hint="Laissez vide pour retirer le nom.">
          <input value={value} onChange={(e) => setValue(e.target.value)} maxLength={150} autoFocus />
        </Field>
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? 'Enregistrement…' : 'Enregistrer'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function lineTone(status: string): string {
  switch (status) {
    case 'VALIDE':
      return 'green';
    case 'COMPTE':
      return 'info';
    case 'A_COMPTER':
      return 'orange';
    case 'REFUSE':
      return 'red';
    default:
      return 'neutral';
  }
}

function CountModal({
  inventoryId,
  line,
  onClose,
  onSaved,
}: {
  inventoryId: string;
  line: InventoryLine;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [qtyCounted, setQtyCounted] = useState(
    line.qtyCounted ? String(Number(line.qtyCounted)) : '',
  );
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setSubmitting(true);
    setError(null);
    try {
      await inventoriesApi.countLine(inventoryId, line.id, { qtyCounted: Number(qtyCounted) });
      onSaved();
    } catch (err) {
      setError(errorMessage(err, 'Saisie impossible'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal title="Saisir la quantité comptée" onClose={onClose}>
      <form onSubmit={handleSubmit} className="form-grid">
        <ErrorMessage message={error} />
        <div className="detail-summary">
          <div>
            <span className="muted">Article</span>
            <strong>{line.article ? `${line.article.code} — ${line.article.designation}` : '—'}</strong>
          </div>
          <div>
            <span className="muted">Lot</span>
            <strong>{line.lot?.lotNumber ?? '—'}</strong>
          </div>
          <div>
            <span className="muted">Emplacement</span>
            <strong>{line.location?.label ?? '—'}</strong>
          </div>
          <div>
            <span className="muted">Théorique</span>
            <strong><Qty value={line.qtyTheoretical} /></strong>
          </div>
        </div>
        <Field label="Quantité comptée">
          <input
            type="number"
            step="0.001"
            min="0"
            value={qtyCounted}
            onChange={(e) => setQtyCounted(e.target.value)}
            required
            autoFocus
          />
        </Field>
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? 'Enregistrement…' : 'Enregistrer'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function ValidateModal({
  inventoryId,
  line,
  onClose,
  onSaved,
}: {
  inventoryId: string;
  line: InventoryLine;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [decision, setDecision] = useState<InventoryDecision>('AJUSTEMENT');
  const [lossReason, setLossReason] = useState('');
  const [lotId, setLotId] = useState(line.lotId != null ? String(line.lotId) : '');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  // D20 : un AJUSTEMENT negatif ou une PERTE retire du stock, donc peut empieter.
  const [overlap, setOverlap] = useState<ReservationOverlapConfirmation | null>(null);
  const dernierPayload = useRef<Parameters<typeof inventoriesApi.validateLine>[2] | null>(null);

  // On determine si l'article est suivi par lot. La ligne peut ne pas embarquer
  // `isLotTracked`, on recharge donc l'article ; tant que c'est inconnu, on reste
  // permissif côté UI (le serveur tranche de toute façon).
  const articleInfo = useAsync(() => articlesApi.get(line.articleId), [line.articleId]);
  const lotTracked = articleInfo.data?.isLotTracked === true;

  // Lots de l'article, y compris épuisés : un écart peut porter sur un lot à zéro.
  const lots = useAsync(
    () => (lotTracked ? lotsApi.list({ articleId: line.articleId, includeExhausted: true }) : Promise.resolve([])),
    [line.articleId, lotTracked],
  );

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (lotTracked && !lotId) {
      setError('Le lot est obligatoire pour un article suivi par lot.');
      return;
    }
    await envoyer({
      decision,
      lossReason: decision === 'PERTE' ? lossReason : undefined,
      lotId: lotId ? Number(lotId) : null,
    });
  }

  async function envoyer(payload: Parameters<typeof inventoriesApi.validateLine>[2]) {
    setSubmitting(true);
    setError(null);
    dernierPayload.current = payload;
    try {
      await inventoriesApi.validateLine(inventoryId, line.id, payload);
      setOverlap(null);
      onSaved();
    } catch (err) {
      const conflict = overlapConfirmation(err);
      if (conflict) setOverlap(conflict);
      else setError(errorMessage(err, 'Validation impossible'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal title="Valider la ligne d'inventaire" onClose={onClose}>
      <form onSubmit={handleSubmit} className="form-grid">
        <ErrorMessage message={error} />
        <p className="muted">
          Article : {line.article?.code} — {line.article?.designation}
          <br />
            Écart : <Qty value={line.variance} />
        </p>
        <Field
          label={lotTracked ? 'Lot (obligatoire)' : 'Lot'}
          hint={
            lotTracked
              ? "Article suivi par lot : sélectionnez le lot de l'écart."
              : "Facultatif pour un article non suivi par lot."
          }
        >
          <SearchSelect
            options={(lots.data ?? []).map((l) => ({
              id: l.id,
              label: l.exhausted ? `${l.lotNumber} (épuisé)` : l.lotNumber,
            }))}
            value={lotId ? Number(lotId) : null}
            onChange={(id) => setLotId(id ? String(id) : '')}
            placeholder={articleInfo.loading ? 'Chargement…' : 'Sélectionner un lot…'}
          />
        </Field>
        <Field label="Décision">
          <select value={decision} onChange={(e) => setDecision(e.target.value as InventoryDecision)}>
            <option value="AJUSTEMENT">AJUSTEMENT</option>
            <option value="PERTE">PERTE</option>
          </select>
        </Field>
        {decision === 'PERTE' ? (
          <Field label="Motif de la perte">
            <input value={lossReason} onChange={(e) => setLossReason(e.target.value)} />
          </Field>
        ) : null}
        <div className="form-actions">
          <button type="button" className="btn" onClick={onClose}>
            Annuler
          </button>
          <button type="submit" className="btn btn-primary" disabled={submitting}>
            {submitting ? 'Validation…' : 'Valider'}
          </button>
        </div>
      </form>

      {overlap ? (
        <OverlapConfirm
          conflict={overlap}
          busy={submitting}
          onCancel={() => setOverlap(null)}
          onConfirm={() => {
            const p = dernierPayload.current;
            if (p) void envoyer({ ...p, confirmToken: overlap.confirmToken });
          }}
        />
      ) : null}
    </Modal>
  );
}
