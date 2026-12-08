"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.availableStock = availableStock;
exports.createMovement = createMovement;
exports.cancelMovement = cancelMovement;
exports.reactivateMovement = reactivateMovement;
exports.deleteMovement = deleteMovement;
exports.updateMovement = updateMovement;
const prisma_1 = require("../prisma");
const client_1 = require("@prisma/client");
const apiError_1 = require("../utils/apiError");
const audit_1 = require("../utils/audit");
const decimal_1 = require("../utils/decimal");
const confirmToken_1 = require("../utils/confirmToken");
const reservationOverlap_1 = require("./reservationOverlap");
const nonNegativeStock_1 = require("./nonNegativeStock");
const movementLinks_1 = require("./movementLinks");
/** Somme precise (Decimal) du stock disponible pour un article/lot/depot/emplacement. */
async function availableStockDeci(opts, db = prisma_1.prisma) {
    const moves = await db.move.findMany({
        where: {
            articleId: opts.articleId,
            status: 'ACTIF',
            depotId: opts.depotId,
            locationId: opts.locationId ?? null,
            lotId: opts.lotId === undefined ? undefined : opts.lotId,
            ...(opts.excludeIds && opts.excludeIds.length ? { id: { notIn: opts.excludeIds } } : {}),
        },
        select: { quantity: true, sens: true },
    });
    return moves.reduce((acc, m) => acc.add((0, decimal_1.dec)(m.quantity).mul(m.sens)), new client_1.Prisma.Decimal(0));
}
/** Stock disponible (number, arrondi 3 decimales) pour un article/lot/depot/emplacement. */
async function availableStock(opts, db = prisma_1.prisma) {
    return (0, decimal_1.toNumber)(await availableStockDeci(opts, db));
}
async function assertLotRequired(input, db) {
    const article = await db.article.findUnique({
        where: { id: input.articleId },
        select: { isLotTracked: true, currency: true },
    });
    if (!article)
        throw (0, apiError_1.notFound)('Article introuvable');
    if (article.isLotTracked && !input.lotId && !input.lotFacultatif) {
        throw (0, apiError_1.badRequest)("Le lot est obligatoire pour cet article (lot-tracé)");
    }
    return article;
}
/**
 * Verrou pessimiste sur la ligne Article (SELECT ... FOR UPDATE) pour serialiser
 * les mouvements concurrents et eviter la survente (check-then-act).
 */
async function lockArticle(tx, articleId) {
    await tx.$queryRaw `SELECT id FROM "articles" WHERE id = ${articleId} FOR UPDATE`;
}
/**
 * Verifie la disponibilite sur la cellule source et RENVOIE son stock. Le stock
 * est reutilise par le controle d'empietement D20 : les deux portent sur la meme
 * cellule (article + lot + depot + emplacement), le recalculer serait une seconde
 * requete identique.
 */
async function assertAvailable(input, checkDepotId, db) {
    const stock = await availableStockDeci({
        articleId: input.articleId,
        lotId: input.lotId,
        depotId: checkDepotId,
        locationId: input.locationId,
    }, db);
    if (stock.lessThan((0, decimal_1.dec)(input.quantity))) {
        throw (0, apiError_1.badRequest)(`Stock insuffisant pour l'article ${input.articleId} (disponible : ${(0, decimal_1.toNumber)(stock)})`);
    }
    return stock;
}
/**
 * Un RETOUR rend de la merchandise sortie chez un client : il est donc refuse sur un
 * article qui n'a jamais eu de SORTIE, et le total rendu ne peut pas depasser le total
 * sorti.
 *
 * Seuls les mouvements SORTIE comptent comme departs client. PERTE et TRANSFERT
 * sont exclus : une perte retrouvee se regle par un AJUSTEMENT (qui reintegre
 * le stock). Les reservations n'ont plus de type de mouvement du tout (D20) :
 * une reservation honoree genere un vrai SORTIE a la validation, et c'est ce
 * SORTIE-la qui compte comme depart client.
 */
/**
 * Un RETOUR rend de la merchandise sortie chez un client : il est donc refuse sur un
 * article qui n'a jamais eu de SORTIE, et le total rendu ne peut pas depasser le total
 * sorti.
 *
 * Seuls les mouvements SORTIE comptent comme departs client. PERTE et TRANSFERT
 * sont exclus : une perte retrouvee se regle par un AJUSTEMENT (qui reintegre
 * le stock). Les reservations n'ont plus de type de mouvement du tout (D20) :
 * une reservation honoree genere un vrai SORTIE a la validation, et c'est ce
 * SORTIE-la qui compte comme depart client.
 *
 * `excludeId` (modification d'une ligne existante) retire la ligne en cours de
 * correction des deux totaux : sans cela, un RETOUR corrige se compterait lui-meme
 * dans « deja retourne » et refuserait sa propre correction.
 */
async function assertRetourCoherent(input, db, excludeId) {
    const mouvements = await db.move.findMany({
        where: {
            articleId: input.articleId,
            status: 'ACTIF',
            type: { code: client_1.MoveTypeCode.SORTIE },
            ...(excludeId != null ? { id: { not: excludeId } } : {}),
        },
        select: { sens: true, quantity: true },
    });
    const sorti = mouvements.reduce((acc, m) => (m.sens < 0 ? acc.add((0, decimal_1.dec)(m.quantity)) : acc), new client_1.Prisma.Decimal(0));
    const rendus = await db.move.findMany({
        where: {
            articleId: input.articleId,
            status: 'ACTIF',
            type: { code: client_1.MoveTypeCode.RETOUR },
            ...(excludeId != null ? { id: { not: excludeId } } : {}),
        },
        select: { sens: true, quantity: true },
    });
    const rendu = rendus.reduce((acc, m) => (m.sens > 0 ? acc.add((0, decimal_1.dec)(m.quantity)) : acc), new client_1.Prisma.Decimal(0));
    if (sorti.lessThanOrEqualTo(0)) {
        throw (0, apiError_1.badRequest)("Un retour rend de la marchandise déjà sortie : aucun mouvement SORTIE n'existe pour cet article. Enregistrez d'abord la sortie correspondante, sinon le retour créerait du stock sans origine.");
    }
    const cumul = rendu.add((0, decimal_1.dec)(input.quantity));
    if (cumul.greaterThan(sorti)) {
        throw (0, apiError_1.badRequest)(`Le retour dépasse les sorties de l'article (total sorti : ${(0, decimal_1.toNumber)(sorti)}, déjà retourné : ${(0, decimal_1.toNumber)(rendu)}). Vérifiez les mouvements de l'article ou enregistrez la sortie manquante avant de relancer ce retour.`);
    }
}
/**
 * D20, regle 3 — POINT DE CONTROLE UNIQUE.
 *
 * Toute operation qui retire du stock passe ici : sortie, perte, ajustement
 * negatif, pret, et cloture d'inventaire. Ces operations creent toutes leurs
 * mouvements par `createMovement`, il n'y a donc aucune autre porte a surveiller.
 *
 * Une reservation ACTIF fige des lots sans toucher au stock. Si l'operation
 * retire plus que ce que le stock laisse une fois les promesses honorees, elle
 * mord dans une promesse : on refuse, on explique (Y, X, Z, overlap = X + Z − Y)
 * et on rend un jeton. Le client repose la meme operation avec ce jeton si et
 * seulement si l'utilisateur a repondu oui ; l'accord preleve alors exactement
 * `overlap` unites sur les promesses concernees, ce qui laisse la promesse
 * restante egale au stock restant.
 *
 * D20, decision 4 : c'est aussi la porte de `reactivateMovement`. Reactiver un
 * mouvement annule le remet dans le calcul du stock, donc en retire a nouveau.
 * Sans ce controle, une promesse ACTIF pouvait etre amputee sans confirmation et
 * l'ecran Etat de stock affichait « deja reserve » au-dela de 100 %.
 *
 * Le controle est volontairement place APRES les tests de disponibilite : inutile
 * de demander a l'utilisateur d'accepter une amputation sur une operation qui de
 * toute facon echouerait.
 *
 * Renvoie les amputations reellement consenties (liste vide si l'ecriture est
 * libre) : l'appelant les joint a sa propre trace d'audit.
 */
async function assertNoReservedOverlap(input, sens, stockCellule, userId, db) {
    if (sens >= 0 || stockCellule === null)
        return [];
    const cell = {
        articleId: input.articleId,
        lotId: input.lotId ?? null,
        depotId: input.depotId,
        locationId: input.locationId ?? null,
    };
    const conflit = await (0, reservationOverlap_1.detectOverlap)({
        cell,
        stockCellule,
        quantite: (0, decimal_1.dec)(input.quantity),
        operation: input.type,
        ...(input.geste ? { geste: input.geste } : {}),
    }, db);
    if (!conflit)
        return [];
    const payload = (0, reservationOverlap_1.overlapTokenPayload)(conflit, userId);
    if (!(0, confirmToken_1.verifyConfirmToken)(input.confirmToken, payload)) {
        throw (0, apiError_1.conflict)(conflit.message, {
            code: 'RESERVATION_EMPIETEMENT',
            confirmation: {
                ...conflit,
                // Token a renvoyer tel quel avec la meme operation si l'utilisateur accepte.
                confirmToken: (0, reservationOverlap_1.issueOverlapToken)(conflit, userId),
            },
        });
    }
    // Accord explicite : on preleve l'overlap sur les promesses concernees.
    const amputations = await (0, reservationOverlap_1.consumeOverlap)((0, decimal_1.dec)(conflit.overlap), cell, db);
    // m1 : la trace doit porter l'IDENTifiant de ce qu'elle decrit. Une confirmation
    // peut amputer plusieurs parties a la fois — une cellule porte les promesses de
    // plusieurs reservations — et une trace par partie est donc la seule qui ne
    // mente pas : `entity_id` devient enfin un `reservation_allocation.id`, et non plus
    // l'`articleId`, qui ne designait aucune ligne de la table. Le contexte du conflit
    // (Y, X, Z, overlap, formule, operation) est repris sur chaque trace pour qu'elle
    // reste lisible isolement, avec la part reellement prelevee et sa reservation.
    for (const a of amputations) {
        await (0, audit_1.audit)(userId, 'VALIDATION', 'reservation_allocation', a.allocationId, {
            motif: 'EMPIETEMENT_RESERVATION_CONFIRME',
            operation: input.type,
            articleId: conflit.articleId,
            lot: conflit.lotNumber,
            lotId: conflit.lotId,
            depotId: conflit.depotId,
            locationId: conflit.locationId,
            Y_stockDuLot: conflit.stockCellule,
            X_reserve: conflit.reserve,
            Z_aSortir: conflit.quantite,
            overlap: conflit.overlap,
            formule: 'overlap = X + Z − Y',
            reservationId: a.reservationId,
            reservationRef: a.reservationRef,
            quantitePrelevee: a.quantite,
            ...(input.geste ? { geste: input.geste } : {}),
        });
    }
    return amputations;
}
/**
 * Sens (signe) qu'un type de mouvement applique au stock. La creation s'en sert pour
 * determiner l'ecriture ; la modification s'en sert uniquement pour verifier que le
 * sens recu est toujours celui de la ligne enregistree : il ne doit jamais changer.
 */
function sensDuType(type, sensFourni) {
    switch (type) {
        case client_1.MoveTypeCode.ENTREE:
        case client_1.MoveTypeCode.RETOUR:
        case client_1.MoveTypeCode.INVENTAIRE:
            return 1;
        case client_1.MoveTypeCode.SORTIE:
        case client_1.MoveTypeCode.PERTE:
        case client_1.MoveTypeCode.TRANSFERT:
            return -1;
        case client_1.MoveTypeCode.AJUSTEMENT:
            return sensFourni ?? 1;
        default:
            return 1;
    }
}
/**
 * Cree le lot saisi dans le formulaire de mouvement, s'il y en a un, et renvoie
 * l'entree de mouvement avec son identifiant. Le lot nait dans la meme transaction
 * que le mouvement : soit les deux existent, soit aucun.
 *
 * Reserve aux operations qui font ENTRER du stock (reception, retour, inventaire,
 * ajustement positif) : une sortie ne peut pas inventer un lot. Un numero deja
 * present pour l'article est signale (409 LOT_EXISTANT) avec le lot trouve, pour
 * que l'ecran propose « Utiliser ce lot existant » au lieu de fusionner en silence
 * deux lots physiques distincts (meme regle que les emprunts).
 */
async function resolveNewLot(input, db) {
    if (!input.newLot)
        return input;
    if (input.lotId) {
        throw (0, apiError_1.badRequest)('Choisissez soit un lot existant, soit un nouveau lot.');
    }
    const sens = sensDuType(input.type, input.sens);
    const autorise = input.type === client_1.MoveTypeCode.ENTREE ||
        input.type === client_1.MoveTypeCode.RETOUR ||
        input.type === client_1.MoveTypeCode.INVENTAIRE ||
        (input.type === client_1.MoveTypeCode.AJUSTEMENT && sens > 0);
    if (!autorise) {
        throw (0, apiError_1.badRequest)('Un nouveau lot ne peut être saisi que pour une réception, un retour, un inventaire ou un ajustement positif.');
    }
    const lotNumber = input.newLot.lotNumber.trim().replace(/\s+/g, ' ');
    const article = await db.article.findUnique({
        where: { id: input.articleId },
        select: { id: true },
    });
    if (!article)
        throw (0, apiError_1.notFound)('Article introuvable');
    const existing = await db.lot.findFirst({
        where: { articleId: input.articleId, lotNumber: { equals: lotNumber, mode: 'insensitive' } },
        select: { id: true, lotNumber: true },
    });
    if (existing) {
        throw (0, apiError_1.conflict)(`Le lot « ${existing.lotNumber} » existe déjà pour cet article.`, {
            code: 'LOT_EXISTANT',
            lot: { id: existing.id, lotNumber: existing.lotNumber },
        });
    }
    const created = await db.lot.create({
        data: {
            articleId: input.articleId,
            lotNumber,
            expiryDate: input.newLot.expiryDate ?? null,
        },
    });
    // Meme regle que la page Lots et que les emprunts : un article qui porte un lot
    // est suivi par lot.
    await db.article.updateMany({
        where: { id: input.articleId, isLotTracked: false },
        data: { isLotTracked: true },
    });
    return { ...input, lotId: created.id };
}
async function createMovementTx(rawInput, userId, db) {
    // Le verrou article est pris avant toute creation de lot : deux saisies
    // concurrentes sur le meme article restent serialisees.
    await lockArticle(db, rawInput.articleId);
    // Un lot saisi a la volee est cree dans cette transaction ; le reste de la
    // fonction travaille ensuite avec son identifiant, comme pour un lot existant.
    const input = await resolveNewLot(rawInput, db);
    const article = await assertLotRequired(input, db);
    const currency = input.currency ?? article.currency ?? 'DZD';
    const sens = sensDuType(input.type, input.sens);
    // Les qualificatifs d'ajustement n'ont de sens que sur un ajustement NEGATIF.
    // On les neutralise partout ailleurs pour ne pas laisser de valeurs orphelines.
    const ajustementNegatif = input.type === client_1.MoveTypeCode.AJUSTEMENT && sens < 0;
    // Controle de disponibilite pour les mouvements negatifs (0.4 : bloquer).
    // Le stock de la cellule source est conserve : c'est le Y du controle D20.
    let stockCellule = null;
    if (input.type === client_1.MoveTypeCode.SORTIE || input.type === client_1.MoveTypeCode.PERTE) {
        stockCellule = await assertAvailable(input, input.depotId, db);
    }
    if (input.type === client_1.MoveTypeCode.AJUSTEMENT && sens < 0) {
        stockCellule = await assertAvailable(input, input.depotId, db);
    }
    if (input.type === client_1.MoveTypeCode.RETOUR) {
        await assertRetourCoherent(input, db);
    }
    if (input.type === client_1.MoveTypeCode.TRANSFERT) {
        if (!input.depotDestId) {
            throw (0, apiError_1.badRequest)('Un TRANSFERT nécessite un dépôt destination');
        }
        if (input.depotDestId === input.depotId) {
            throw (0, apiError_1.badRequest)('Dépôt source et destination identiques');
        }
        stockCellule = await assertAvailable(input, input.depotId, db);
    }
    // Prévention stock négatif : toute opération retirant du stock doit être confirmée
    // explicitement si elle générerait un solde négatif.
    if (sens < 0) {
        await (0, nonNegativeStock_1.assertNoNegativeStock)({
            articleId: input.articleId,
            lotId: input.lotId,
            depotId: input.depotId,
            locationId: input.locationId,
            quantity: input.quantity,
            type: input.type,
            confirmToken: input.confirmToken,
        }, sens, userId, db);
    }
    // D20, regle 3 : seul passage oblige pour toute operation qui retire du stock.
    await assertNoReservedOverlap(input, sens, stockCellule, userId, db);
    const typeId = (await db.moveType.findUniqueOrThrow({ where: { code: input.type } })).id;
    const data = {
        typeId,
        articleId: input.articleId,
        quantity: input.quantity,
        sens,
        movementDate: input.movementDate,
        depotId: input.depotId,
        locationId: input.locationId,
        depotDestId: input.type === client_1.MoveTypeCode.TRANSFERT ? input.depotDestId : null,
        locationDestId: input.type === client_1.MoveTypeCode.TRANSFERT ? input.locationDestId : null,
        lotId: input.lotId,
        partnerId: input.partnerId,
        docNumber: input.docNumber,
        unitPrice: input.unitPrice,
        currency,
        observation: input.observation,
        adjustNature: ajustementNegatif ? (input.adjustNature ?? null) : null,
        adjustMotif: ajustementNegatif ? (input.adjustMotif ?? null) : null,
        inventoryId: input.inventoryId,
        createdBy: userId,
    };
    if (input.type === client_1.MoveTypeCode.TRANSFERT) {
        const sortie = await db.move.create({ data: { ...data, sens: -1 } });
        const entree = await db.move.create({
            data: {
                ...data,
                sens: 1,
                depotId: input.depotDestId,
                depotDestId: null,
                locationId: input.locationDestId,
                locationDestId: null,
                linkMoveId: sortie.id,
            },
        });
        await db.move.update({
            where: { id: sortie.id },
            data: { linkMoveId: entree.id },
        });
        return { sortie, entree };
    }
    return db.move.create({ data });
}
/**
 * Cree un mouvement.
 * - Appel autonome : ouvre une transaction, verrouille l'article et journalise.
 * - Appel compose (db fourni) : s'execute dans la transaction de l'appelant, sans audit
 *   (l'appelant journalise l'operation de plus haut niveau).
 */
async function createMovement(input, userId, db) {
    if (db) {
        return createMovementTx(input, userId, db);
    }
    const result = await prisma_1.prisma.$transaction((tx) => createMovementTx(input, userId, tx));
    if (input.type === client_1.MoveTypeCode.TRANSFERT) {
        const r = result;
        await (0, audit_1.audit)(userId, 'CREATION', 'movement', String(r.sortie.id), {
            type: 'TRANSFERT',
            articleId: input.articleId,
            sortie: r.sortie.id,
            entree: r.entree.id,
        });
    }
    else {
        const r = result;
        await (0, audit_1.audit)(userId, 'CREATION', 'movement', String(r.id), {
            type: input.type,
            articleId: input.articleId,
            quantity: input.quantity,
            sens: input.type === client_1.MoveTypeCode.AJUSTEMENT ? (input.sens ?? 1) : undefined,
            adjustNature: input.type === client_1.MoveTypeCode.AJUSTEMENT && (input.sens ?? 1) < 0
                ? (input.adjustNature ?? null)
                : null,
            adjustMotif: input.type === client_1.MoveTypeCode.AJUSTEMENT && (input.sens ?? 1) < 0
                ? (input.adjustMotif ?? null)
                : null,
        });
    }
    return result;
}
/**
 * Annule un mouvement et, pour un TRANSFERT, sa moitie liee.
 *
 * F3 : l'annulation retire du stock exactement comme la creation — dans le cas
 * inverse. Annuler une ENTREE (`sens +1`) fait DISPARAITRE ce qu'elle avait
 * apporte, annuler la moitie SORTIE d'un TRANSFERT reprend la marchandise a sa
 * source : dans les deux cas la cellule perd de la quantite, donc une promesse
 * ACTIF peut etre amputee sans que personne ne l'ait demande. Symetrique de la
 * reactivation (F1, decision D20 n° 4), qui avait ete traitee et pas l'annulation.
 *
 * Le controle est donc le meme, avec la meme formule `X + Z - Y`, le meme refus
 * 409, le meme jeton signe et la meme trace d'audit des amputations consenties.
 * Seule difference : ici Y est le stock AVANT annulation et Z la quantite que
 * l'annulation va retirer, ce qui donne la meme inequation
 * `X + Z <= Y` — l'annulation est donc traitee comme une sortie de meme
 * quantite, ce qui est exact.
 *
 * Une ANNULATION qui rend du stock (annuler une SORTIE) ne peut pas morde une
 * promesse : elle en libere. `assertNoReservedOverlap` ne s'y declenche donc pas,
 * et rien n'a besoin d'etre change.
 *
 * `operation` est le code du mouvement annule, alors qu'il s'agit d'un retrait :
 * le message dit « annulation de l'ENTREE » plutot que « SORTIE », ce qui est plus
 * honnete pour l'utilisateur. La formule, elle, reste `X + Z - Y`.
 */
async function cancelMovement(moveId, userId, confirmToken, linkConfirmToken) {
    const move = await prisma_1.prisma.move.findUnique({
        where: { id: moveId },
        include: {
            type: true,
            loan: {
                select: {
                    id: true,
                    type: true,
                    quantity: true,
                    partner: { select: { name: true } },
                    article: { select: { code: true, designation: true } },
                    _count: { select: { restitutions: true } },
                },
            },
            restitutions: {
                select: {
                    id: true,
                    loanId: true,
                    type: true,
                    quantity: true,
                    loan: {
                        select: {
                            id: true,
                            type: true,
                            quantity: true,
                            partner: { select: { name: true } },
                            article: { select: { code: true, designation: true } },
                        },
                    },
                },
            },
            reservation: {
                select: {
                    id: true,
                    ref: true,
                    status: true,
                    partner: { select: { name: true } },
                },
            },
            inventoryLine: {
                select: {
                    id: true,
                    inventoryId: true,
                    inventory: { select: { id: true, code: true, status: true } },
                },
            },
        },
    });
    if (!move)
        throw (0, apiError_1.notFound)('Mouvement introuvable');
    if (move.status === 'ANNULE')
        throw (0, apiError_1.badRequest)('Mouvement déjà annulé');
    // Un mouvement peut être la trace d'un AUTRE document (prêt, emprunt,
    // restitution, validation de réservation, clôture d'inventaire). Annuler la
    // ligne sans corriger ce document le laisserait faux : on refuse d'abord en
    // listant les liens et les conséquences, puis l'administrateur confirme.
    //
    // Un prêt/emprunt qui possède déjà des restitutions est un cas de BLOCAGE : les
    // supprimer en cascade effacerait des retours enregistrés. L'administrateur doit
    // d'abord annuler les restitutions, ce qui ramène le prêt à son état antérieur.
    const blocking = (0, movementLinks_1.blockingLinkMessage)(move);
    if (blocking)
        throw (0, apiError_1.conflict)(blocking, { code: 'MOUVEMENT_LIE_RESTITUTIONS' });
    const links = await (0, movementLinks_1.describeMovementLinks)(move);
    if (links.length > 0 && !(0, movementLinks_1.verifyCancelLinkToken)(linkConfirmToken, moveId, userId)) {
        const confirmation = (0, movementLinks_1.linkedMovementConfirmation)(moveId, userId, links);
        throw (0, apiError_1.conflict)(confirmation.message, {
            code: 'MOUVEMENT_LIE_A_CONFIRMATION',
            confirmation,
        });
    }
    const paire = move.type.code === client_1.MoveTypeCode.TRANSFERT
        ? await prisma_1.prisma.move.findFirst({ where: { linkMoveId: moveId }, include: { type: true } })
        : null;
    // Moitie dont l'annulation RETIRE du stock. Le stock d'une cellule est la somme
    // des `quantite x sens` des mouvements ACTIFS : retirer une ENTREE (`sens +1`)
    // fait BAISSER la cellule, alors que retirer une SORTIE (`sens -1`) la fait
    // monter. La moitie a surveiller est donc l'ENTREE, et pour un TRANSFERT c'est
    // sa moitie destination — l'inverse exact de la reactivation, ou l'on
    // re-integrait la SORTIE.
    const retirant = [move, paire].find((m) => m != null && m.sens > 0) ?? null;
    let amputations = [];
    const result = await prisma_1.prisma.$transaction(async (tx) => {
        await tx.$queryRaw `SELECT id FROM "articles" WHERE id = ${move.articleId} FOR UPDATE`;
        if (retirant) {
            // Y = stock de la cellule tel qu'il est, l'annulation n'ayant pas encore eu
            // lieu : c'est exactement la valeur contre laquelle la formule s'applique.
            const stockCellule = await availableStockDeci({
                articleId: retirant.articleId,
                lotId: retirant.lotId,
                depotId: retirant.depotId,
                locationId: retirant.locationId,
            }, tx);
            // Prévention stock négatif : annuler une ENTREE/TRF destination retire du stock
            await (0, nonNegativeStock_1.assertNoNegativeStock)({
                articleId: retirant.articleId,
                lotId: retirant.lotId,
                depotId: retirant.depotId,
                locationId: retirant.locationId,
                quantity: (0, decimal_1.toNumber)(retirant.quantity, 3),
                type: retirant.type.code,
                confirmToken: confirmToken ?? null,
            }, -1, userId, tx);
            // La disponibilite d'ABORD, comme dans `createMovementTx` : une annulation ne
            // peut pas rendre une cellule negative. Ce controle ne se confond pas avec
            // l'empietement D20 — celui-la dit « tu prends sur une promesse », celui-ci dit
            // « il n'y a plus de marchandise » — et il ne se contourne pas par une
            // confirmation. La difference est de nature : le manque d'une SORTIE est toujours
            // borne par une promesse reelle que l'amputation rend honnete ; ici il n'y a
            // rien a amputer, et confirmer consignerait un stock negatif que ni l'ecran Etat
            // de stock ni la valorisation ne savent representer. Le refus est donc sans issue.
            //
            // Le calcul est direct : le stock de la cellule inclut encore cette ENTREE, donc
            // `stock - quantite >= 0` equivaut a `stock >= quantite`.
            const apresAnnulation = stockCellule.sub((0, decimal_1.dec)(retirant.quantity));
            if (apresAnnulation.lessThan(0)) {
                throw (0, apiError_1.badRequest)(`Annulation impossible : la marchandise entrée par ce mouvement a déjà été consommée depuis. ` +
                    `L'annulation ferait passer le stock du dépôt ${retirant.depotId}` +
                    `${retirant.lotId != null ? `, lot ${retirant.lotId}` : ''} de ${(0, decimal_1.toNumber)(stockCellule, 3)} à ` +
                    `${(0, decimal_1.toNumber)(apresAnnulation, 3)} unité(s). ` +
                    `Si la consommation est une erreur, réactivez d'abord le mouvement correspondant ; ` +
                    `sinon, consignez-la en PERTE ou en AJUSTEMENT d'inventaire. ` +
                    `Aucune modification n'a été enregistrée.`);
            }
            amputations = await assertNoReservedOverlap({
                type: retirant.type.code,
                articleId: retirant.articleId,
                quantity: (0, decimal_1.toNumber)(retirant.quantity, 3),
                movementDate: retirant.movementDate,
                depotId: retirant.depotId,
                locationId: retirant.locationId,
                lotId: retirant.lotId,
                confirmToken: confirmToken ?? null,
                geste: 'à retirer par cette annulation',
            }, 
            // `sens` negatif : du point de vue de la cellule, l'annulation de cette ENTREE
            // est exactement une SORTIE de la meme quantite. C'est ce que la formule
            // `X + Z - Y` doit recevoir, et `assertNoReservedOverlap` ne s'interesse qu'aux
            // retraits — sans ce signe, il ne ferait rien et le controle serait silencieusement
            // inoperant.
            -1, stockCellule, userId, tx);
        }
        // Correction des documents liés AVANT de basculer la ligne : la transaction
        // englobe les deux, donc un échec laisse le mouvement ACTIF et le document
        // intact. Le stock suivra tout seul (seuls les mouvements ACTIFS comptent).
        const linkedDocuments = links.length > 0 ? await (0, movementLinks_1.applyLinkedCancellation)(tx, move) : {};
        const updatedMove = await tx.move.update({
            where: { id: moveId },
            data: { status: 'ANNULE', canceledBy: userId, canceledAt: new Date() },
        });
        if (move.type.code === client_1.MoveTypeCode.TRANSFERT) {
            await tx.move.updateMany({
                where: { linkMoveId: moveId, status: 'ACTIF' },
                data: { status: 'ANNULE', canceledBy: userId, canceledAt: new Date() },
            });
        }
        // m3 : la reponse renvoyait l'instantane relu AVANT la mise a jour, donc
        // l'ecran reaffichait « ACTIF » juste apres avoir annule. On renvoie la ligne
        // ecrite, avec son statut et sa date d'annulation.
        return { updatedMove, linkedDocuments };
    });
    await (0, audit_1.audit)(userId, 'ANNULATION', 'movement', String(moveId), {
        moveId,
        type: move.type.code,
        articleId: move.articleId,
        quantity: move.quantity,
        ...(amputations.length ? { amputations } : {}),
        ...(links.length > 0 ? { linkedDocuments: result.linkedDocuments } : {}),
    });
    return result.updatedMove;
}
/**
 * Reactive un mouvement annule (retour au statut ACTIF).
 * Le stock etant recalcule a partir des mouvements ACTIFS, la reactivation
 * modifie le stock disponible : on re-valide donc la disponibilite du stock
 * (hors mouvement reactivé) pour les mouvements qui diminuent le stock,
 * et un TRANSFERT reactive aussi sa moitié liée (entree/sortie).
 *
 * D20, decision 4 : la reactivation retire a nouveau du stock, elle repasse donc
 * par le point de controle d'empietement des reservations ACTIF, exactement comme
 * la creation (meme formule `X + Z − Y`, meme refus 409, meme jeton signe, meme
 * trace). Deux corrections en decoulent :
 *   - le controle porte sur la moitie RETIRANTE du couple. Un TRANSFERT est deux
 *     lignes liees (SORTIE source + ENTREE destination) et la demande porte sur
 *     l'une ou l'autre : reactiver via la moitie ENTREE reactivait silencieusement
 *     la SORTIE, sans meme revalider la disponibilite ;
 *   - un accord utilisateur preleve l'overlap sur les promesses concernees ; ces
 *     amputations sont jointes a la trace de reactivation.
 *
 * Le mouvement a reactiver est encore ANNULE, donc deja exclu du stock : la
 * re-validation mesure donc l'etat courant, comme si la sortie n'avait jamais eu
 * lieu.
 */
async function reactivateMovement(moveId, userId, confirmToken) {
    const move = await prisma_1.prisma.move.findUnique({
        where: { id: moveId },
        include: { type: true },
    });
    if (!move)
        throw (0, apiError_1.notFound)('Mouvement introuvable');
    if (move.status !== 'ANNULE')
        throw (0, apiError_1.badRequest)('Mouvement déjà actif');
    // Un mouvement annulé qui portait un document lié ne peut pas être réactivé
    // seul : la correction a supprimé le prêt/la restitution, ou rouvert la
    // réservation/l'inventaire. Le remettre ACTIF créerait une ligne de stock sans
    // document, ou une seconde sortie pour une réservation déjà rouverte.
    if (move.reservationId != null) {
        throw (0, apiError_1.conflict)('Ce mouvement est la sortie générée par la validation d’une réservation. ' +
            'Il ne peut pas être réactivé seul : la réservation a été rouverte, revalidez-la ou corrigez-la.');
    }
    if (move.inventoryId != null) {
        throw (0, apiError_1.conflict)('Ce mouvement a été généré par la clôture d’un inventaire. ' +
            'Il ne peut pas être réactivé seul : la ligne d’inventaire a été rouverte, corrigez-la ou revalidez-la.');
    }
    if (await (0, movementLinks_1.wasLinkedCancellation)(moveId)) {
        throw (0, apiError_1.conflict)('Ce mouvement appartenait à un prêt, un emprunt ou une restitution supprimé lors de son annulation. ' +
            'Il ne peut pas être réactivé seul : ressaisissez l’opération depuis la page Prêts & Emprunts.');
    }
    const paire = move.type.code === client_1.MoveTypeCode.TRANSFERT
        ? await prisma_1.prisma.move.findFirst({
            where: { linkMoveId: moveId },
            include: { type: true },
        })
        : null;
    // Moitie qui retire reellement du stock. Pour un TRANSFERT c'est toujours la
    // SORTIE, que la demande porte sur l'une ou l'autre des deux lignes.
    const retirant = [move, paire].find((m) => m != null && m.sens < 0) ?? null;
    let amputations = [];
    const updated = await prisma_1.prisma.$transaction(async (tx) => {
        await tx.$queryRaw `SELECT id FROM "articles" WHERE id = ${move.articleId} FOR UPDATE`;
        // Re-validation de disponibilite ET controle d'empietement D20 : stock ACTUEL
        // hors mouvement(s) réactive(s).
        if (retirant) {
            const excludeIds = paire ? [move.id, paire.id] : [move.id];
            const stockCellule = await availableStockDeci({
                articleId: retirant.articleId,
                lotId: retirant.lotId,
                depotId: retirant.depotId,
                locationId: retirant.locationId,
                excludeIds,
            }, tx);
            if (stockCellule.lessThan((0, decimal_1.dec)(retirant.quantity))) {
                throw (0, apiError_1.badRequest)(`Stock insuffisant pour réactiver ce mouvement (disponible : ${(0, decimal_1.toNumber)(stockCellule)})`);
            }
            // Prévention stock négatif : réactiver retire à nouveau du stock
            await (0, nonNegativeStock_1.assertNoNegativeStock)({
                articleId: retirant.articleId,
                lotId: retirant.lotId,
                depotId: retirant.depotId,
                locationId: retirant.locationId,
                quantity: (0, decimal_1.toNumber)(retirant.quantity, 3),
                type: retirant.type.code,
                confirmToken: confirmToken ?? null,
            }, retirant.sens < 0 ? -1 : retirant.sens, userId, tx);
            amputations = await assertNoReservedOverlap({
                type: retirant.type.code,
                articleId: retirant.articleId,
                quantity: (0, decimal_1.toNumber)(retirant.quantity),
                movementDate: retirant.movementDate,
                depotId: retirant.depotId,
                locationId: retirant.locationId,
                lotId: retirant.lotId,
                confirmToken: confirmToken ?? null,
            }, retirant.sens, stockCellule, userId, tx);
        }
        const updatedMove = await tx.move.update({
            where: { id: moveId },
            data: { status: 'ACTIF', canceledBy: null, canceledAt: null },
        });
        if (paire) {
            await tx.move.updateMany({
                where: { id: paire.id, status: 'ANNULE' },
                data: { status: 'ACTIF', canceledBy: null, canceledAt: null },
            });
        }
        return updatedMove;
    });
    await (0, audit_1.audit)(userId, 'REACTIVATION', 'movement', String(moveId), {
        moveId,
        type: move.type.code,
        articleId: move.articleId,
        quantity: move.quantity,
        ...(amputations.length ? { amputations } : {}),
    });
    return updated;
}
/**
 * Supprime COMPLETEMENT un mouvement du journal des E/S. Autorise UNIQUEMENT les
 * mouvements annulés (le stock ne tient compte que des mouvements ACTIFS : une
 * suppression ne modifie donc pas le stock). Pour un TRANSFERT annulé, la moitié
 * liée (entree/sortie) est supprimée aussi. Operation journalisée (SUPPRESSION).
 */
async function deleteMovement(moveId, userId) {
    const move = await prisma_1.prisma.move.findUnique({
        where: { id: moveId },
        include: {
            type: true,
            article: { select: { code: true, designation: true } },
            lot: { select: { lotNumber: true } },
            depot: true,
            location: true,
            partner: { select: { name: true } },
        },
    });
    if (!move)
        throw (0, apiError_1.notFound)('Mouvement introuvable');
    if (move.status !== 'ANNULE')
        throw (0, apiError_1.badRequest)('Seul un mouvement annulé peut être supprimé du journal');
    // Moitié liée d'un TRANSFERT (chacune pointe sur l'autre via linkMoveId).
    let pairId = move.type.code === client_1.MoveTypeCode.TRANSFERT ? move.linkMoveId : null;
    if (pairId == null && move.type.code === client_1.MoveTypeCode.TRANSFERT) {
        pairId =
            (await prisma_1.prisma.move.findFirst({
                where: { linkMoveId: moveId },
                select: { id: true },
            }))?.id ?? null;
    }
    if (pairId != null) {
        const pair = await prisma_1.prisma.move.findUnique({
            where: { id: pairId },
            select: { status: true },
        });
        if (!pair || pair.status !== 'ANNULE')
            pairId = null;
    }
    try {
        const deleted = await prisma_1.prisma.$transaction(async (tx) => {
            // Détache les eventuelles references avant suppression (FK self-reference).
            await tx.move.updateMany({ where: { linkMoveId: moveId }, data: { linkMoveId: null } });
            if (pairId != null) {
                await tx.move.updateMany({ where: { linkMoveId: pairId }, data: { linkMoveId: null } });
                await tx.move.delete({ where: { id: pairId } });
            }
            return tx.move.delete({ where: { id: moveId } });
        });
        await (0, audit_1.audit)(userId, 'SUPPRESSION', 'movement', String(moveId), {
            moveId,
            type: move.type.code,
            articleId: move.articleId,
            articleCode: move.article?.code,
            lot: move.lot?.lotNumber ?? null,
            quantity: move.quantity,
            sens: move.sens,
            depot: move.depot?.label ?? null,
            location: move.location?.label ?? null,
            movementDate: move.movementDate,
            observation: move.observation,
            ...(pairId != null ? { pairMoveId: pairId } : {}),
        });
        return deleted;
    }
    catch (e) {
        if (e instanceof client_1.Prisma.PrismaClientKnownRequestError && e.code === 'P2003') {
            throw (0, apiError_1.conflict)('Suppression impossible : ce mouvement est lié à un prêt, un retour de prêt ou une ligne d’inventaire.');
        }
        throw e;
    }
}
/**
 * MODIFIE un mouvement DEJA ENREGISTRE (administrateur uniquement, `movement:edit`).
 *
 * Regle fondamentale : une correction n'est PAS une nouvelle ecriture de stock.
 * Le stock etant calcule a partir des mouvements ACTIFS, toucher a la quantite, au
 * type/sens, a l'article, au lot ou au depot ferait varier le stock sans passer par les
 * controles de la saisie (disponibilite, stock negatif, empietement D20). Ces champs
 * sont donc FIGES : le serveur refute toute tentative de les changer, y compris par
 * appel direct a l'API, et la modification ne porte que sur les donnees
 * administratives (date, acteur, numero de document, prix, observation, nature/motif
 * d'un ajustement negatif). Aucun recalcul de stock, aucune amputation de reservation,
 * aucun controle de creation n'est execute ici.
 *
 * Si la QUANTITE (ou un autre champ de stock) est erronee, il faut annuler le mouvement
 * puis en saisir un nouveau : c'est le seul moyen de faire bouger le stock, et cela
 * reste trace et soumis aux controles normaux.
 *
 * Les mouvements appartenant a un autre document (pret, restitution, inventaire,
 * reservation, transfert) restent proteges : on ne corrige que la piece porteuse.
 */
async function updateMovement(moveId, input, userId) {
    const move = await prisma_1.prisma.move.findUnique({
        where: { id: moveId },
        include: {
            type: true,
            loan: { select: { id: true } },
            restitutions: { select: { id: true } },
            inventoryLine: { select: { id: true } },
        },
    });
    if (!move)
        throw (0, apiError_1.notFound)('Mouvement introuvable');
    if (move.status !== 'ACTIF') {
        throw (0, apiError_1.badRequest)('Seul un mouvement ACTIF peut être modifié. Réactivez-le d’abord, ou corrigez l’opération qui l’a annulé.');
    }
    if (move.type.code === client_1.MoveTypeCode.TRANSFERT || input.type === client_1.MoveTypeCode.TRANSFERT) {
        throw (0, apiError_1.badRequest)('Un TRANSFERT est deux lignes liées : il ne peut pas être modifié ligne à ligne. Annulez le transfert, puis ressaisissez-le.');
    }
    if (move.loan || move.restitutions.length > 0) {
        throw (0, apiError_1.conflict)('Ce mouvement appartient à un prêt ou à une restitution de prêt : modifiez le prêt lui-même.');
    }
    if (move.inventoryId != null || move.inventoryLine) {
        throw (0, apiError_1.conflict)('Ce mouvement a été généré par la clôture d’un inventaire : il porte l’écart validé. Corrigez l’inventaire ou annulez le mouvement.');
    }
    if (move.reservationId != null) {
        throw (0, apiError_1.conflict)('Ce mouvement a été généré par la validation d’une réservation : corrigez la réservation, ou annulez puis ressaisissez la sortie.');
    }
    // Champs qui determinent la contribution du mouvement au stock : ils doivent rester
    // STRICTEMENT identiques a ceux de la ligne enregistree. Le controle cote serveur est
    // indispensable : desactiver un champ dans le formulaire ne protege pas l'API.
    const champsStock = [
        ['type', move.type.code === input.type],
        ['article', move.articleId === input.articleId],
        ['quantité', (0, decimal_1.dec)(move.quantity).equals((0, decimal_1.dec)(input.quantity))],
        ['sens', move.sens === sensDuType(input.type, input.sens)],
        ['dépôt', move.depotId === input.depotId],
        ['emplacement', (move.locationId ?? null) === (input.locationId ?? null)],
        ['lot', (move.lotId ?? null) === (input.lotId ?? null)],
        ['dépôt destination', (move.depotDestId ?? null) === (input.depotDestId ?? null)],
        ['emplacement destination', (move.locationDestId ?? null) === (input.locationDestId ?? null)],
    ];
    const champsModifies = champsStock.filter(([, ok]) => !ok).map(([libelle]) => libelle);
    if (champsModifies.length > 0) {
        throw new apiError_1.ApiError(400, 'MOUVEMENT_CHAMP_IMMUTABLE', `Ces champs ne sont pas modifiables sur un mouvement enregistré : ${champsModifies.join(', ')}. ` +
            'Annulez le mouvement et créez-en un nouveau.', { champs: champsModifies });
    }
    // Type et sens etant figes, on prefere la valeur ENREGISTREE a celle recue pour
    // deciding de la nature/motif : aucune derivation ne peut faire bouger le stock.
    const ajustementNegatif = move.type.code === client_1.MoveTypeCode.AJUSTEMENT && move.sens < 0;
    const observation = ajustementNegatif ? null : (input.observation ?? null);
    const adjustNature = ajustementNegatif ? (input.adjustNature ?? null) : null;
    const adjustMotif = ajustementNegatif ? (input.adjustMotif ?? null) : null;
    const currency = input.currency ?? move.currency;
    // Une seule ecriture, aucun $transaction de stock, aucun verrou d'article, aucun
    // controle d'empietement : la ligne de mouvement reste exactement la meme ecriture.
    const updated = await prisma_1.prisma.move.update({
        where: { id: moveId },
        data: {
            movementDate: input.movementDate,
            partnerId: input.partnerId ?? null,
            docNumber: input.docNumber ?? null,
            unitPrice: input.unitPrice ?? null,
            currency,
            observation,
            adjustNature,
            adjustMotif,
        },
    });
    await (0, audit_1.audit)(userId, 'MODIFICATION', 'movement', String(moveId), {
        moveId,
        motif: 'MODIFICATION_ADMINISTRATIVE_SANS_RECALCUL_STOCK',
        avant: {
            type: move.type.code,
            articleId: move.articleId,
            quantity: (0, decimal_1.toNumber)(move.quantity, 3),
            sens: move.sens,
            depotId: move.depotId,
            lotId: move.lotId,
            locationId: move.locationId,
            depotDestId: move.depotDestId,
            locationDestId: move.locationDestId,
            partnerId: move.partnerId,
            movementDate: move.movementDate,
            docNumber: move.docNumber,
            unitPrice: move.unitPrice != null ? (0, decimal_1.toNumber)(move.unitPrice, 4) : null,
            currency: move.currency,
            observation: move.observation,
            adjustNature: move.adjustNature,
            adjustMotif: move.adjustMotif,
        },
        apres: {
            // Les champs de stock sont repris tels quels : la trace ne doit pas laisser
            // croire qu'ils ont ete ecrits.
            type: move.type.code,
            articleId: move.articleId,
            quantity: (0, decimal_1.toNumber)(move.quantity, 3),
            sens: move.sens,
            depotId: move.depotId,
            lotId: move.lotId,
            locationId: move.locationId,
            depotDestId: move.depotDestId,
            locationDestId: move.locationDestId,
            partnerId: input.partnerId ?? null,
            movementDate: input.movementDate,
            docNumber: input.docNumber ?? null,
            unitPrice: input.unitPrice ?? null,
            currency,
            observation,
            adjustNature,
            adjustMotif,
        },
    });
    return updated;
}
//# sourceMappingURL=movementService.js.map