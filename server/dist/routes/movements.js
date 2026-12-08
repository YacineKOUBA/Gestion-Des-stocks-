"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const client_1 = require("@prisma/client");
const prisma_1 = require("../prisma");
const permissions_1 = require("../auth/permissions");
const movementService_1 = require("../services/movementService");
const apiError_1 = require("../utils/apiError");
const parse_1 = require("../utils/parse");
const movement_1 = require("../validators/movement");
const permissions_2 = require("../middlewares/permissions");
const router = (0, express_1.Router)();
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
router.get('/', (0, permissions_2.requirePermission)('movement:read'), async (req, res) => {
    const q = req.query;
    const where = {};
    if (q.articleId)
        where.articleId = Number(q.articleId);
    if (q.depotId)
        where.depotId = Number(q.depotId);
    if (q.lotId)
        where.lotId = Number(q.lotId);
    if (q.partnerId)
        where.partnerId = Number(q.partnerId);
    if (q.partnerSearch) {
        where.partner = { name: { contains: String(q.partnerSearch), mode: 'insensitive' } };
    }
    // Recherche libre sur l'article : code OU designation, insensible a la casse.
    // Le filtre par acteur (`partnerId`) reste independant et peut se combiner.
    if (q.articleSearch) {
        const articleSearch = String(q.articleSearch);
        where.article = {
            OR: [
                { code: { contains: articleSearch, mode: 'insensitive' } },
                { designation: { contains: articleSearch, mode: 'insensitive' } },
            ],
        };
    }
    if (q.type)
        where.type = { code: q.type };
    // Exclusion d'un type (utilisee par la page Mouvement pour retirer definitivement
    // la PERTE de la liste et du comptage). Elle s'applique au comptage ET a la
    // requete, sinon la pagination et le total « X sur N » compteraient des lignes
    // invisibles. Un filtre `type` explicite reste prioritaire et exclut deja les
    // autres types.
    else if (q.excludeType)
        where.type = { code: { not: String(q.excludeType) } };
    if (q.from)
        where.movementDate = { gte: new Date(String(q.from)) };
    if (q.to)
        where.movementDate = { ...where.movementDate, lte: new Date(String(q.to)) };
    // Pagination : le plafond de 500 est dur, mais le total reel est toujours renvoye
    // dans X-Total-Count pour que le client affiche "X sur N" au lieu de tronquer en silence.
    const limitRaw = Number(q.limit);
    const offsetRaw = Number(q.offset);
    const limit = Math.min(Math.max(Number.isFinite(limitRaw) && limitRaw > 0 ? Math.trunc(limitRaw) : DEFAULT_LIMIT, 1), MAX_LIMIT);
    const offset = Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.trunc(offsetRaw) : 0;
    const [total, moves] = await prisma_1.prisma.$transaction([
        prisma_1.prisma.move.count({ where }),
        prisma_1.prisma.move.findMany({
            where,
            include: {
                type: true,
                article: { select: { code: true, designation: true, unit: { select: { code: true, label: true } } } },
                lot: true,
                depot: true,
                location: true,
                partner: { select: { name: true } },
            },
            // Tri du plus recent au plus ancien. `movementDate` ne porte que le JOUR
            // (colonne DATE) : l'heure affichee dans la colonne D&H vient de `createdAt`.
            // Il faut donc departager les mouvements d'une meme journee par `createdAt`
            // (heure reelle), pas par `id`, sinon l'ordre ne suit pas l'heure affichee.
            // `id` reste le dernier critere pour un tri totalement stable (pagination).
            orderBy: [{ movementDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
            take: limit,
            skip: offset,
        }),
    ]);
    res.setHeader('X-Total-Count', String(total));
    res.setHeader('X-Limit', String(limit));
    res.setHeader('X-Offset', String(offset));
    res.json(moves);
});
router.post('/', (0, permissions_2.requirePermission)('movement:write'), async (req, res) => {
    const input = (0, parse_1.parse)(movement_1.movementSchema, req.body);
    // D26 : l'AJUSTEMENT est reserve a l'administrateur (demande de la direction generale).
    // Le controle porte sur la route de SAISIE MANUELLE : la cloture d'inventaire genere
    // egalement des AJUSTEMENT, mais elle passe par `inventory:decide`, deja reserve a
    // l'administrateur, et n'emprunte donc pas cette porte.
    if (input.type === client_1.MoveTypeCode.AJUSTEMENT && !(0, permissions_1.can)(req.user.role, 'movement:adjust')) {
        throw (0, apiError_1.forbidden)("Le mouvement d'AJUSTEMENT est réservé à l'administrateur");
    }
    // D31 : le Magasinier et l'Administration des ventes ne choisissent pas la date d'un
    // nouveau mouvement, elle est ATTRIBUEE automatiquement (le jour meme), comme pour
    // toute saisie "magasinier". Le champ est desactive dans le formulaire, mais un champ
    // desactive ne protege rien : n'importe quel appel direct a l'API pourrait antidater
    // une ecriture et fausser l'historique et le stock valorise a une date donnee. On
    // ignore donc la date recue pour ces profils, sans refuser la requete (la saisie reste
    // possible, c'est la date qui n'est pas negociable).
    const dateAttribueeAuto = req.user.role === 'MAGASINIER' || req.user.role === 'SALES_ADMIN';
    const movementDate = dateAttribueeAuto ? new Date() : new Date(input.movementDate);
    const move = await (0, movementService_1.createMovement)({ ...input, movementDate }, req.user.id);
    res.status(201).json(move);
});
// D30 : modification d'une ligne de mouvement existante. Reservee a l'administrateur
// (`movement:edit`) : corriger une ligne deja ecrite deplace du stock et peut decaler un
// bon, un pret ou une ligne d'inventaire qui s'y adossent. La route applique les memes
// controles que la creation, empietement de reservation compris (jeton renvoye en 409).
router.put('/:id', (0, permissions_2.requirePermission)('movement:edit'), async (req, res) => {
    const id = (0, parse_1.toBigInt)(req.params.id);
    const input = (0, parse_1.parse)(movement_1.movementUpdateSchema, req.body);
    const move = await (0, movementService_1.updateMovement)(id, { ...input, movementDate: new Date(input.movementDate) }, req.user.id);
    res.json(move);
});
// Annulation / reactivation / suppression : correction apres coup, reservee a l'administrateur.
router.patch('/:id/cancel', (0, permissions_2.requirePermission)('movement:revise'), async (req, res) => {
    const id = (0, parse_1.toBigInt)(req.params.id);
    // F3 : annuler une ENTREE, ou la moitie SORTIE d'un TRANSFERT, retire du stock ;
    // l'operation est donc soumise au meme controle d'empietement que la creation et
    // que la reactivation. Le client renvoie le jeton signe si l'utilisateur a accepte
    // l'amputation des reservations.
    //
    // Un mouvement peut en outre etre lie a un pret/emprunt, une restitution, une
    // validation de reservation ou un inventaire : le serveur refuse alors en listant
    // les consequences, et le client rejoue avec `linkConfirmToken` une fois que
    // l'administrateur a confirme. Les deux jetons sont independants et peuvent
    // accompagner le meme rejeu.
    const data = (0, parse_1.parse)(movement_1.cancelMovementSchema, req.body ?? {});
    res.json(await (0, movementService_1.cancelMovement)(id, req.user.id, data.confirmToken ?? null, data.linkConfirmToken ?? null));
});
router.patch('/:id/reactivate', (0, permissions_2.requirePermission)('movement:revise'), async (req, res) => {
    const id = (0, parse_1.toBigInt)(req.params.id);
    // D20 : reactiver un mouvement SORTIE retire a nouveau du stock, l'operation est
    // donc soumise au meme controle d'empietement que la creation. Le client renvoie
    // le jeton signe si l'utilisateur a accepte l'amputation des reservations.
    const data = (0, parse_1.parse)(movement_1.reactivateSchema, req.body ?? {});
    res.json(await (0, movementService_1.reactivateMovement)(id, req.user.id, data.confirmToken ?? null));
});
// Suppression complete d'un mouvement ANNULÉ du journal des E/S (tracée dans l'audit).
router.delete('/:id', (0, permissions_2.requirePermission)('movement:revise'), async (req, res) => {
    const id = (0, parse_1.toBigInt)(req.params.id);
    res.json(await (0, movementService_1.deleteMovement)(id, req.user.id));
});
exports.default = router;
//# sourceMappingURL=movements.js.map