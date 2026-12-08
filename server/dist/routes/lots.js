"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const prisma_1 = require("../prisma");
const lotFlag_1 = require("../utils/lotFlag");
const parse_1 = require("../utils/parse");
const validators_1 = require("../validators");
const decimal_1 = require("../utils/decimal");
const client_1 = require("@prisma/client");
const audit_1 = require("../utils/audit");
const apiError_1 = require("../utils/apiError");
const lotStock_1 = require("../utils/lotStock");
const permissions_1 = require("../middlewares/permissions");
const router = (0, express_1.Router)();
/**
 * Borne de periode sur une colonne DATE (Prisma la renvoie a minuit UTC). On construit
 * la date en UTC explicite pour ne pas decaler d'un jour selon le fuseau du serveur.
 * La borne haute inclut la journee entiere.
 */
function borneDate(raw, finDeJournee, libelle) {
    if (typeof raw !== 'string' || !raw.trim())
        return null;
    const value = raw.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw (0, apiError_1.badRequest)(`${libelle} doit etre une date au format AAAA-MM-JJ`);
    }
    const d = new Date(`${value}T${finDeJournee ? '23:59:59.999' : '00:00:00.000'}Z`);
    if (Number.isNaN(d.getTime()))
        throw (0, apiError_1.badRequest)(`${libelle} invalide`);
    return d;
}
router.get('/', (0, permissions_1.requirePermission)('lot:read'), async (req, res) => {
    const flag = req.query.flag;
    const articleId = req.query.articleId ? Number(req.query.articleId) : undefined;
    const familyId = req.query.familyId ? Number(req.query.familyId) : undefined;
    const from = borneDate(req.query.expiryFrom, false, 'Date de péremption Du');
    const to = borneDate(req.query.expiryTo, true, 'Date de péremption Au');
    const search = req.query.search?.trim();
    // includeExhausted : les lots a stock ZERO restent masques par defaut. Les operations
    // qui font entrer du stock (reception, retour, inventaire, ajustement positif) doivent
    // pouvoir cibler un lot vide, y compris un lot neuf jamais mouvemente.
    const includeExhausted = req.query.includeExhausted === 'true';
    const now = new Date();
    // D24 : un drapeau inconnu est REFUSE. Avant, il etait ignore et le filtre renvoyait
    // tous les lots : un `?flag=ROUGE` lettre-morte apres le changement d'echelle aurait
    // affiché la liste complete en faisant croire qu'il avait filtre.
    const bornes = flag ? (0, lotFlag_1.expiryWhere)(flag, now) : {};
    if (flag && !bornes) {
        throw (0, apiError_1.badRequest)(`Drapeau de péremption inconnu : ${flag}. Valeurs acceptées : ${lotFlag_1.LOT_FLAGS.join(', ')}.`);
    }
    // La famille et la recherche sont combinees en AND via un tableau : la recherche
    // est un OR (n° de lot OU code/désignation 1/2) qu'il ne faut pas ecraser avec le
    // filtre d'article de la famille.
    const and = [];
    if (familyId)
        and.push({ article: { familyId } });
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
        ...(flag ? { expiryDate: { not: null, ...bornes.expiryDate } } : {}),
        ...(and.length > 0 ? { AND: and } : {}),
    };
    const lots = await prisma_1.prisma.lot.findMany({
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
    const stocks = await (0, lotStock_1.lotStocks)(lots.map((l) => l.id));
    const visibles = includeExhausted ? lots : lots.filter((l) => !(0, lotStock_1.isLotExhausted)(stocks.get(l.id)));
    res.json(visibles.map((l) => {
        const stock = stocks.get(l.id);
        return {
            ...l,
            quantity: (0, decimal_1.toNumber)(stock?.quantity ?? new client_1.Prisma.Decimal(0)),
            exhausted: (0, lotStock_1.isLotExhausted)(stock),
            // Historique de sortie du lot : permet de proposer en tete d'un RETOUR les lots
            // par lesquels la marchandise est reellement sortiee.
            sortiQty: (0, decimal_1.toNumber)(stock?.sortiQty ?? new client_1.Prisma.Decimal(0)),
            lastExitAt: stock?.lastExitAt ?? null,
            flag: (0, lotFlag_1.lotFlag)(l.expiryDate, now),
        };
    }));
});
// D16 : la creation et la modification d'un lot n'étaient protegees par aucune porte
// (donc ouvertes au magasinier). Elles le deviennent explicitement.
router.post('/', (0, permissions_1.requirePermission)('lot:write'), async (req, res) => {
    const data = (0, parse_1.parse)(validators_1.lotSchema, req.body);
    // Un lot n'existe que pour un article suivi par lot : creer le premier lot d'un
    // article coche donc automatiquement « suivi par lot » sur la fiche article.
    // Sans cela, l'article resterait non suivi alors qu'il possede deja des lots, et
    // les selecteurs de lot des mouvements ne s'afficheraient pas.
    const lot = await prisma_1.prisma.$transaction(async (tx) => {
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
    await (0, audit_1.audit)(req.user.id, 'CREATION', 'lot', String(lot.id), {
        articleId: data.articleId,
        lotNumber: data.lotNumber,
        ...(data.unitPrice != null ? { unitPrice: data.unitPrice } : {}),
    });
    res.status(201).json(lot);
});
router.put('/:id', (0, permissions_1.requirePermission)('lot:write'), async (req, res) => {
    const id = Number(req.params.id);
    const data = (0, parse_1.parse)(validators_1.lotUpdateSchema, req.body);
    // Unicite (article, numero de lot) : la contrainte @@unique le garantit en base, mais on
    // verifie d'abord pour renvoyer un message clair (exclut le lot en cours de modification).
    // NB : comme le PUT est partiel, on ne controle l'unicite que si les deux champs definissant
    // la contrainte sont fournis (sinon un PUT ne modifiant que l'observation serait a tort rejete).
    if (data.articleId !== undefined && data.lotNumber !== undefined) {
        const existing = await prisma_1.prisma.lot.findFirst({
            where: { articleId: data.articleId, lotNumber: data.lotNumber },
        });
        if (existing && existing.id !== id) {
            throw (0, apiError_1.conflict)(`Un lot avec le numéro « ${data.lotNumber} » existe déjà pour cet article.`);
        }
    }
    const lot = await prisma_1.prisma.$transaction(async (tx) => {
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
    await (0, audit_1.audit)(req.user.id, 'MODIFICATION', 'lot', String(id), {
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
router.delete('/:id', (0, permissions_1.requirePermission)('lot:delete'), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
        throw (0, apiError_1.badRequest)('Identifiant invalide');
    }
    const lot = await prisma_1.prisma.lot.findUnique({ where: { id } });
    if (!lot)
        throw (0, apiError_1.notFound)('Lot introuvable');
    const [stocks, moves, allocations, bonLines, inventoryLines, activeAllocations, openLoans, openInventoryLines] = await Promise.all([
        (0, lotStock_1.lotStocks)([id]),
        prisma_1.prisma.move.count({ where: { lotId: id } }),
        prisma_1.prisma.reservationAllocation.count({ where: { lotId: id } }),
        prisma_1.prisma.bonLine.count({ where: { lotId: id } }),
        prisma_1.prisma.inventoryLine.count({ where: { lotId: id } }),
        prisma_1.prisma.reservationAllocation.count({ where: { lotId: id, reservation: { status: 'ACTIF' } } }),
        prisma_1.prisma.loan.count({
            where: { move: { is: { lotId: id } }, status: { in: ['OUVERT', 'PARTIEL'] } },
        }),
        prisma_1.prisma.inventoryLine.count({ where: { lotId: id, inventory: { status: 'OUVERTE' } } }),
    ]);
    const stock = stocks.get(id)?.quantity ?? new client_1.Prisma.Decimal(0);
    if (stock.greaterThan(0)) {
        throw (0, apiError_1.conflict)(`Suppression impossible : ce lot contient encore ${(0, decimal_1.toNumber)(stock, 3)} unité(s) en stock. ` +
            'Sortez ou ajustez le stock jusqu’à zéro avant de le supprimer.');
    }
    if (stock.lessThan(0)) {
        throw (0, apiError_1.conflict)(`Suppression impossible : le stock de ce lot est négatif (${(0, decimal_1.toNumber)(stock, 3)}). ` +
            "Corrigez d'abord cette anomalie par un mouvement d'entrée ou un ajustement.");
    }
    if (activeAllocations > 0) {
        throw (0, apiError_1.conflict)('Suppression impossible : ce lot est promis par une réservation active. ' +
            'Annulez ou validez cette réservation avant de le supprimer.');
    }
    if (openLoans > 0) {
        throw (0, apiError_1.conflict)('Suppression impossible : un prêt/emprunt en cours utilise ce lot. ' +
            'Attendez sa restitution complète avant de le supprimer.');
    }
    if (openInventoryLines > 0) {
        throw (0, apiError_1.conflict)('Suppression impossible : ce lot figure dans un inventaire ouvert. ' +
            "Clôturez l'inventaire avant de le supprimer.");
    }
    await prisma_1.prisma.lot.delete({ where: { id } });
    await (0, audit_1.audit)(req.user.id, 'SUPPRESSION', 'lot', String(id), {
        articleId: lot.articleId,
        lotNumber: lot.lotNumber,
        stock: (0, decimal_1.toNumber)(stock, 3),
        // References historiques detachees par ON DELETE SET NULL, conservees ici pour
        // savoir ce que la suppression a delie sans effacer les operations.
        detachedReferences: { moves, allocations, bonLines, inventoryLines },
    });
    res.json({ id: lot.id });
});
exports.default = router;
//# sourceMappingURL=lots.js.map