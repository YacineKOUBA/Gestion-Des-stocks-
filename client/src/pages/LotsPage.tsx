import { useState, type FormEvent } from 'react';
import { articlesApi, lotsApi, referentialApi } from '../services/endpoints';
import { errorMessage, useAsync } from '../hooks/useAsync';
import { Card, ErrorMessage, Field, LotFlagBadge, Modal, PageHeader, SearchSelect, Spinner } from '../components/ui';
import { DataTable, type Column } from '../components/DataTable';
import { Qty } from '../components/Qty';
import type { Lot, LotFlagCode } from '../types';
import { formatDate, formatMoney } from '../utils/format';
import { useAuth } from '../context/AuthContext';
import { articleSearchOptions } from '../utils/searchOptions';

/** D24 : du plus urgent au plus calme, pour que le deroulant se lise comme l'echelle. */
const FLAGS: LotFlagCode[] = ['PERIME', 'ORANGE', 'JAUNE', 'VERT'];

export function LotsPage() {
  const { can } = useAuth();
  const [flag, setFlag] = useState('');
  const [familyId, setFamilyId] = useState('');
  const [search, setSearch] = useState('');
  const [expiryFrom, setExpiryFrom] = useState('');
  const [expiryTo, setExpiryTo] = useState('');
  // Les lots dont le stock est a ZERO sont masques par defaut (epuises), y compris les
  // lots neufs pas encore receptionnes. L'admin les affiche pour les consulter ou les
  // supprimer ; l'état de la case est la seule source de verite.
  const [includeExhausted, setIncludeExhausted] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<Lot | null>(null);
  const families = useAsync(() => referentialApi.families(), [], { label: 'Familles' });
  const lots = useAsync(
    () =>
      lotsApi.list({
        flag: flag || undefined,
        familyId: familyId ? Number(familyId) : undefined,
        search: search.trim() || undefined,
        expiryFrom: expiryFrom || undefined,
        expiryTo: expiryTo || undefined,
        includeExhausted,
      }),
    [flag, familyId, search, expiryFrom, expiryTo, includeExhausted],
  );

  // Suppression definitive, alignee sur la regle serveur : autorisee seulement si le
  // stock est a zero. L'historique est conserve mais detache de ce lot (SET NULL).
  async function handleDelete(l: Lot) {
    if (
      !window.confirm(
        `Supprimer définitivement le lot « ${l.lotNumber} » ?\n` +
          'Suppression autorisée uniquement si son stock est à zéro. ' +
          "L'historique des mouvements, réservations et prêts est conservé, mais ne sera plus rattaché à ce lot. " +
          "L'opération est tracée dans le journal d'audit.",
      )
    )
      return;
    try {
      await lotsApi.remove(l.id);
      lots.reload();
      window.alert(`Lot « ${l.lotNumber} » supprimé.`);
    } catch (err) {
      window.alert(errorMessage(err, 'Suppression impossible'));
    }
  }

  const columns: Column<Lot>[] = [
    { key: 'lotNumber', header: 'N° lot' },
    { key: 'article', header: 'Article', render: (l) => (l.article ? `${l.article.code} — ${l.article.designation}` : '—') },
    { key: 'quantity', header: 'Stock disponible', align: 'right', render: (l) => (
      <span>
        <Qty value={l.quantity} />
        {l.exhausted ? <span className="muted"> (épuisé)</span> : null}
      </span>
    ) },
    {
      key: 'unitPrice',
      header: 'Prix unitaire',
      align: 'right',
      render: (l) => {
        // Prix du lot si saisi a la creation, sinon prix par defaut de l'article.
        const price = l.unitPrice != null ? l.unitPrice : (l.article?.unitPrice ?? null);
        return price != null ? formatMoney(price, l.article?.currency ?? 'DZD') : '—';
      },
    },
    { key: 'fabricDate', header: 'Fabrication', render: (l) => formatDate(l.fabricDate) },
    { key: 'expiryDate', header: 'Péremption', render: (l) => formatDate(l.expiryDate) },
    {
      key: 'flag',
      header: 'Alerte',
      render: (l) => {
        // Le drapeau vient du serveur (lotFlag), seule source de verite de la regle
        // de peremption : ne pas le recalculer ici. Un lot sans date de peremption
        // n'a pas de drapeau, donc pas d'alerte a afficher.
        const f = l.flag;
        if (!f) return '—';
        return <LotFlagBadge flag={f} />;
      },
    },
    {
      key: 'observation',
      header: 'Observation',
      render: (l) => (l.observation && l.observation.trim() ? l.observation.trim() : <span className="muted">—</span>),
    },
    ...(can('lot:write') || can('lot:delete')
      ? [
          {
            key: 'action',
            header: 'Action',
            render: (l: Lot) => (
              <div className="row-actions">
                {can('lot:write') ? (
                  <button type="button" className="btn btn-small" onClick={() => setEditing(l)}>
                    Modifier
                  </button>
                ) : null}
                {can('lot:delete') ? (
                  <button type="button" className="btn btn-small btn-danger" onClick={() => handleDelete(l)}>
                    Supprimer
                  </button>
                ) : null}
              </div>
            ),
          },
        ]
      : []),
  ];

  return (
    <>
      <PageHeader
        title="Lots & péremptions"
        subtitle="Suivi des lots et dates de péremption (Périmé, Orange < 3 mois, Jaune < 6 mois, Vert > 6 mois)"
        actions={
          can('lot:write') ? (
            <button type="button" className="btn btn-primary" onClick={() => setCreating(true)}>
              Nouveau lot
            </button>
          ) : null
        }
      />

      <Card>
        <div className="filters">
          <input
            type="search"
            placeholder="Rechercher par n° de lot, code ou désignation article (1 ou 2)…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select value={flag} onChange={(e) => setFlag(e.target.value)}>
            <option value="">Toutes les alertes</option>
            {FLAGS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
          <select value={familyId} onChange={(e) => setFamilyId(e.target.value)}>
            <option value="">Toutes les familles</option>
            {families.data?.map((f) => (
              <option key={f.id} value={f.id}>
                {f.label}
              </option>
            ))}
          </select>
          <label className="filter-date" title="Période sur la date de péremption">
            <span>Du</span>
            <input type="date" value={expiryFrom} onChange={(e) => setExpiryFrom(e.target.value)} />
          </label>
          <label className="filter-date" title="Période sur la date de péremption">
            <span>Au</span>
            <input type="date" value={expiryTo} onChange={(e) => setExpiryTo(e.target.value)} />
          </label>
          <label className="filter-check">
            <input
              type="checkbox"
              checked={includeExhausted}
              onChange={(e) => setIncludeExhausted(e.target.checked)}
            />
            Afficher les lots épuisés (stock 0)
          </label>
        </div>
      </Card>

      <Card>
        {lots.error ? <ErrorMessage message={lots.error} /> : null}
        {lots.loading && !lots.data ? (
          <Spinner />
        ) : (
          <DataTable
            columns={columns}
            rows={lots.data ?? []}
            rowKey={(l) => l.id}
            empty="Aucun lot."
          />
        )}
      </Card>

      {(creating || editing) ? (
        <LotFormModal
          lot={editing ?? null}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          onSaved={() => {
            // Un lot neuf est a stock zero : sans cette case, il disparaitrait aussitot.
            if (creating) setIncludeExhausted(true);
            setCreating(false);
            setEditing(null);
            lots.reload();
          }}
        />
      ) : null}
    </>
  );
}

function LotFormModal({ lot, onClose, onSaved }: { lot?: Lot | null; onClose: () => void; onSaved: () => void }) {
  const articles = useAsync(() => articlesApi.list(), [], { label: 'Articles' });
  const [form, setForm] = useState({
    articleId: lot ? String(lot.articleId) : '',
    lotNumber: lot?.lotNumber ?? '',
    fabricDate: lot?.fabricDate ? lot.fabricDate.slice(0, 10) : '',
    expiryDate: lot?.expiryDate ? lot.expiryDate.slice(0, 10) : '',
    unitPrice: lot?.unitPrice != null ? String(lot.unitPrice) : '',
    observation: lot?.observation ?? '',
  });
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  function update(key: keyof typeof form, value: string) {
    setForm((prev) => ({ ...prev, [key]: value }));
  }

  // Prix du lot : pre-rempli avec le prix de l'article (modifiable). Ce prix est propre
  // au lot : il n'affecte ni le prix de l'article ni celui des autres lots.
  function handleArticleChange(value: string) {
    const article = articles.data?.find((a) => String(a.id) === value);
    setForm((prev) => ({
      ...prev,
      articleId: value,
      unitPrice: article?.unitPrice != null ? String(article.unitPrice) : '',
    }));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    // Le champ « Article » étant passé en recherche par écriture, le contrôle
    // `required` natif du <select> ne s'applique plus : on le reproduit ici.
    if (!form.articleId) {
      setError('Sélectionnez un article.');
      return;
    }
    setSubmitting(true);
    try {
      const payload = {
        articleId: Number(form.articleId),
        lotNumber: form.lotNumber,
        fabricDate: form.fabricDate || null,
        expiryDate: form.expiryDate || null,
        unitPrice: form.unitPrice ? Number(form.unitPrice) : null,
        observation: form.observation.trim() ? form.observation : null,
      };
      if (lot) {
        await lotsApi.update(lot.id, payload);
      } else {
        await lotsApi.create(payload);
      }
      onSaved();
    } catch (err) {
      setError(errorMessage(err, 'Création impossible'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Modal title={lot ? 'Modifier le lot' : 'Nouveau lot'} onClose={onClose}>
      <form onSubmit={handleSubmit} className="form-grid">
        <ErrorMessage message={error} />
        <Field label="Article">
          <SearchSelect
            options={articleSearchOptions(articles.data)}
            value={form.articleId ? Number(form.articleId) : null}
            onChange={(id) => handleArticleChange(id ? String(id) : '')}
            placeholder="Rechercher un article…"
          />
        </Field>
        {!lot ? (
          <p className="muted" style={{ gridColumn: '1 / -1', margin: 0 }}>
            La création d’un lot active automatiquement la case « suivi par lot » sur la fiche de
            l’article.
          </p>
        ) : null}
        <Field label="N° de lot">
          <input value={form.lotNumber} onChange={(e) => update('lotNumber', e.target.value)} required />
        </Field>
        <Field label="Date de fabrication">
          <input type="date" value={form.fabricDate} onChange={(e) => update('fabricDate', e.target.value)} />
        </Field>
        <Field label="Date de péremption">
          <input type="date" value={form.expiryDate} onChange={(e) => update('expiryDate', e.target.value)} />
        </Field>
        <Field
          label="Prix unitaire du lot"
          hint="Propre à ce lot : n'affecte ni le prix de l'article ni celui des autres lots. Si vide, ce lot utilise le prix de l'article."
        >
          <input
            type="number"
            step="0.0001"
            min="0"
            value={form.unitPrice}
            onChange={(e) => update('unitPrice', e.target.value)}
          />
        </Field>
        <Field label="Observation">
          <textarea value={form.observation} onChange={(e) => update('observation', e.target.value)} rows={3} />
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
