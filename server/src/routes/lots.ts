import { Router } from 'express';
import { prisma } from '../prisma';
import { expiryWhere, lotFlag, LOT_FLAGS } from '../utils/lotFlag';
import { parse } from '../utils/parse';
import { lotSchema, lotUpdateSchema } from '../validators';
import { toNumber } from '../utils/decimal';
import { Prisma } from '@prisma/client';
import { audit } from '../utils/audit';
import { conflict, badRequest, notFound } from '../utils/apiError';
import { isLotExhausted, lotStocks } from '../utils/lotStock';
import { requirePermission } from '../middlewares/permissions';

const router = Router();

/**
 * Borne de periode sur une colonne DATE (Prisma la renvoie a minuit UTC). On construit
 * la date en UTC explicite pour ne pas decaler d'un jour selon le fuseau du serveur.
 * La borne haute inclut la journee entiere.
 */
function borneDate(raw: unknown, finDeJournee: boolean, libelle: string): Date | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const value = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw badRequest(`${libelle} doit etre une date au format AAAA-MM-JJ`);
  }
  const d = new Date(`${value}T${finDeJournee ? '23:59:59.999' : '00:00:00.000'}Z`);
  if (Number.isNaN(d.getTime())) throw badRequest(`${libelle} invalide`);
  return d;
}

router.get('/', requirePermission('lot:read'), async (req, res) => {
  const flag = req.query.flag as string | undefined;
  const articleId = req.query.articleId ? Number(req.query.articleId) : undefined;
  const familyId = req.query.familyId ? Number(req.query.familyId) : undefined;
  const from = borneDate(req.query.expiryFrom, false, 'Date de péremption Du');
  const to = borneDate(req.query.expiryTo, true, 'Date de péremption Au');
  const search = (req.query.search as string | undefined)?.trim();
  // includeExhausted : les lots a stock ZERO restent masques par defaut. Les operations
  // qui font entrer du stock (reception, retour, inventaire, ajustement positif) doivent
  // pouvoir cibler un lot vide, y compris un lot neuf jamais mouvemente.
  const includeExhausted = req.query.includeExhausted === 'true';
  const now = new Date();

  // D24 : un drapeau inconnu est REFUSE. Avant, il etait ignore et le filtre renvoyait
  // tous les lots : un `?flag=ROUGE` lettre-morte apres le changement d'echelle aurait
  // affiché la liste complete en faisant croire qu'il avait filtre.
  const bornes = flag ? expiryWhere(flag, now) : {};
  if (flag && !bornes) {
    throw badRequest(
      `Drapeau de péremption inconnu : ${flag}. Valeurs acceptées : ${LOT_FLAGS.join(', ')}.`,
    );
  }

  // La famille et la recherche sont combinees en AND via un tableau : la recherche
  // est un OR (n° de lot OU code/désignation 1/2) qu'il ne faut pas ecraser avec le
  // filtre d'article de la famille.
  const and: Prisma.LotWhereInput[] = [];
  if (familyId) and.push({ article: { familyId } });
  if (from || to) {
    and.push({
      expiryDate: {
        not: null,
        ...(from ? { gte: from } : {}),
        ...(to ? { lte: to } : {}),
      },
    });
  }
  if (search) {
    and.push({
      OR: [
        { lotNumber: { contains: search, mode: 'insensitive' } },
        {
          article: {
            OR: [
              { code: { contains: search, mode: 'insensitive' } },
              { designation: { contains: search, mode: 'insensitive' } },
              { designation2: { contains: search, mode: 'insensitive' } },
            ],
          },
        },
      ],
    });
  }

  const where = {
    ...(articleId ? { articleId } : {}),
    ...(flag ? { expiryDate: { not: null, ...bornes!.expiryDate } } : {}),
    ...(and.length > 0 ? { AND: and } : {}),
  };

  const lots = await prisma.lot.findMany({
    where,
    include: {
      article: {
        select: { code: true, designation: true, currency: true, unitPrice: true, unit: { select: { code: true } } },
      },
    },
    orderBy: [{ expiryDate: 'asc' }, { id: 'desc' }],
  });

  // Quantite disponible PAR LOT : somme des mouvements actifs de CE lot uniquement
  // (independante des autres lots du meme article). Un lot epuise (solde exactement a
  // zero, meme sans mouvement) est masque par defaut : plus rien a sortir. Il reapparait
  // avec includeExhausted, ou des que du stock revient.
  const stocks = await lotStocks(lots.map((l) => l.id));
  const visibles = includeExhausted ? lots : lots.filter((l) => !isLotExhausted(stocks.get(l.id)));

  res.json(
    visibles.map((l) => {
      const stock = stocks.get(l.id);
      return {
        ...l,
        quantity: toNumber(stock?.quantity ?? new Prisma.Decimal(0)),
        exhausted: isLotExhausted(stock),
        // Historique de sortie du lot : permet de proposer en tete d'un RETOUR les lots
        // par lesquels la marchandise est reellement sortiee.
        sortiQty: toNumber(stock?.sortiQty ?? new Prisma.Decimal(0)),
        lastExitAt: stock?.lastExitAt ?? null,
        flag: lotFlag(l.expiryDate, now),
      };
    }),
  );
});

// D16 : la creation et la modification d'un lot n'étaient protegees par aucune porte
// (donc ouvertes au magasinier). Elles le deviennent explicitement.
router.post('/', requirePermission('lot:write'), async (req, res) => {
  const data = parse(lotSchema, req.body);
  // Un lot n'existe que pour un article suivi par lot : creer le premier lot d'un
  // article coche donc automatiquement « suivi par lot » sur la fiche article.
  // Sans cela, l'article resterait non suivi alors qu'il possede deja des lots, et
  // les selecteurs de lot des mouvements ne s'afficheraient pas.
  const lot = await prisma.$transaction(async (tx) => {
    const created = await tx.lot.create({
      data: {
        articleId: data.articleId,
        lotNumber: data.lotNumber,
        fabricDate: data.fabricDate ?? null,
        expiryDate: data.expiryDate ?? null,
        unitPrice: data.unitPrice ?? null,
        observation: data.observation ?? null,
      },
    });
    await tx.article.updateMany({
      where: { id: data.articleId, isLotTracked: false },
      data: { isLotTracked: true },
    });
    return created;
  });

  // Le prix est propre au lot : jamais applique au prix de l'article (les autres lots
  // du meme article conservent leur propre prix). Si vide, ce lot n'a pas de prix propre
  // et les calculs retomberont sur le prix de l'article.

  await audit(req.user!.id, 'CREATION', 'lot', String(lot.id), {
    articleId: data.articleId,
    lotNumber: data.lotNumber,
    ...(data.unitPrice != null ? { unitPrice: data.unitPrice } : {}),
  });

  res.status(201).json(lot);
});

router.put('/:id', requirePermission('lot:write'), async (req, res) => {
  const id = Number(req.params.id);
  const data = parse(lotUpdateSchema, req.body);

  // Unicite (article, numero de lot) : la contrainte @@unique le garantit en base, mais on
  // verifie d'abord pour renvoyer un message clair (exclut le lot en cours de modification).
  // NB : comme le PUT est partiel, on ne controle l'unicite que si les deux champs definissant
  // la contrainte sont fournis (sinon un PUT ne modifiant que l'observation serait a tort rejete).
  if (data.articleId !== undefined && data.lotNumber !== undefined) {
    const existing = await prisma.lot.findFirst({
      where: { articleId: data.articleId, lotNumber: data.lotNumber },
    });
    if (existing && existing.id !== id) {
      throw conflict(`Un lot avec le numéro « ${data.lotNumber} » existe déjà pour cet article.`);
    }
  }

  const lot = await prisma.$transaction(async (tx) => {
    const updated = await tx.lot.update({
      where: { id },
      data: {
        ...(data.articleId !== undefined ? { articleId: data.articleId } : {}),
        ...(data.lotNumber !== undefined ? { lotNumber: data.lotNumber } : {}),
        ...(data.fabricDate !== undefined ? { fabricDate: data.fabricDate } : {}),
        ...(data.expiryDate !== undefined ? { expiryDate: data.expiryDate } : {}),
        ...(data.unitPrice !== undefined ? { unitPrice: data.unitPrice } : {}),
        ...(data.observation !== undefined ? { observation: data.observation } : {}),
      },
    });
    // Meme regle qu'a la creation : un article qui porte un lot est suivi par lot.
    await tx.article.updateMany({
      where: { id: updated.articleId, isLotTracked: false },
      data: { isLotTracked: true },
    });
    return updated;
  });

  await audit(req.user!.id, 'MODIFICATION', 'lot', String(id), {
    ...(data.lotNumber !== undefined ? { lotNumber: data.lotNumber } : {}),
    ...(data.observation !== undefined ? { observation: data.observation } : {}),
    ...(data.unitPrice != null ? { unitPrice: data.unitPrice } : {}),
  });

  res.json(lot);
});

// Suppression DEFINITIVE d'un lot, reservee a l'administrateur (`lot:delete`).
//
// Regle : un lot ne peut etre supprime que si son STOCK ACTIF est exactement a zero.
// L'historique (mouvements, reservations terminees, bons, inventaires clotures) ne bloque
// plus : les cles etrangeres sont en ON DELETE SET NULL, donc la suppression detache le
// lot de ces lignes sans effacer les operations elles-memes. Le journal d'audit conserve
// l'article et le numero du lot supprime.
//
// En revanche, un lot encore engage reste protege : stock positif, reservation ACTIVE,
// pret/emprunt non solde ou inventaire ouvert. Il faut d'abord solder l'operation.
router.delete('/:id', requirePermission('lot:delete'), async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    throw badRequest('Identifiant invalide');
  }

  const lot = await prisma.lot.findUnique({ where: { id } });
  if (!lot) throw notFound('Lot introuvable');

  const [stocks, moves, allocations, bonLines, inventoryLines, activeAllocations, openLoans, openInventoryLines] =
    await Promise.all([
      lotStocks([id]),
      prisma.move.count({ where: { lotId: id } }),
      prisma.reservationAllocation.count({ where: { lotId: id } }),
      prisma.bonLine.count({ where: { lotId: id } }),
      prisma.inventoryLine.count({ where: { lotId: id } }),
      prisma.reservationAllocation.count({ where: { lotId: id, reservation: { status: 'ACTIF' } } }),
      prisma.loan.count({
        where: { move: { is: { lotId: id } }, status: { in: ['OUVERT', 'PARTIEL'] } },
      }),
      prisma.inventoryLine.count({ where: { lotId: id, inventory: { status: 'OUVERTE' } } }),
    ]);

  const stock = stocks.get(id)?.quantity ?? new Prisma.Decimal(0);
  if (stock.greaterThan(0)) {
    throw conflict(
      `Suppression impossible : ce lot contient encore ${toNumber(stock, 3)} unité(s) en stock. ` +
        'Sortez ou ajustez le stock jusqu’à zéro avant de le supprimer.',
    );
  }
  if (stock.lessThan(0)) {
    throw conflict(
      `Suppression impossible : le stock de ce lot est négatif (${toNumber(stock, 3)}). ` +
        "Corrigez d'abord cette anomalie par un mouvement d'entrée ou un ajustement.",
    );
  }
  if (activeAllocations > 0) {
    throw conflict(
      'Suppression impossible : ce lot est promis par une réservation active. ' +
        'Annulez ou validez cette réservation avant de le supprimer.',
    );
  }
  if (openLoans > 0) {
    throw conflict(
      'Suppression impossible : un prêt/emprunt en cours utilise ce lot. ' +
        'Attendez sa restitution complète avant de le supprimer.',
    );
  }
  if (openInventoryLines > 0) {
    throw conflict(
      'Suppression impossible : ce lot figure dans un inventaire ouvert. ' +
        "Clôturez l'inventaire avant de le supprimer.",
    );
  }

  await prisma.lot.delete({ where: { id } });

  await audit(req.user!.id, 'SUPPRESSION', 'lot', String(id), {
    articleId: lot.articleId,
    lotNumber: lot.lotNumber,
    stock: toNumber(stock, 3),
    // References historiques detachees par ON DELETE SET NULL, conservees ici pour
    // savoir ce que la suppression a delie sans effacer les operations.
    detachedReferences: { moves, allocations, bonLines, inventoryLines },
  });

  res.json({ id: lot.id });
});

export default router;