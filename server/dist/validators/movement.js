"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.movementUpdateSchema = exports.reactivateSchema = exports.cancelMovementSchema = exports.cancelSchema = exports.movementSchema = exports.ADJUST_NATURES = exports.moveTypeEnum = void 0;
const zod_1 = require("zod");
const client_1 = require("@prisma/client");
const currencies_1 = require("../utils/currencies");
exports.moveTypeEnum = zod_1.z.nativeEnum(client_1.MoveTypeCode);
/** Natures proposees pour un ajustement NEGATIF (sortie de stock). */
exports.ADJUST_NATURES = ['PERTE', 'VOLE', 'REBUT', 'CASSE', 'AUCUN'];
exports.movementSchema = zod_1.z
    .object({
    type: exports.moveTypeEnum,
    articleId: zod_1.z.number().int().positive(),
    quantity: zod_1.z.number().positive(),
    movementDate: zod_1.z.coerce.date(),
    depotId: zod_1.z.number().int().positive(),
    locationId: zod_1.z.number().int().positive().nullish(),
    depotDestId: zod_1.z.number().int().positive().nullish(),
    locationDestId: zod_1.z.number().int().positive().nullish(),
    lotId: zod_1.z.number().int().positive().nullish(),
    // Lot non encore reference, cree avec le mouvement. Uniquement pour les
    // operations qui entrent du stock ; la regle depend du type et du sens, elle
    // est donc controlee dans `createMovement` (comme pour les emprunts).
    newLot: zod_1.z
        .object({
        lotNumber: zod_1.z.string().trim().min(1).max(50),
        expiryDate: zod_1.z.coerce.date().nullish(),
    })
        .nullish(),
    partnerId: zod_1.z.number().int().positive().nullish(),
    docNumber: zod_1.z.string().max(50).nullish(),
    unitPrice: zod_1.z.number().nullish(),
    currency: zod_1.z.enum(currencies_1.CURRENCY_CODES).nullish(),
    observation: zod_1.z.string().max(255).nullish(),
    sens: zod_1.z.number().int().refine((v) => v === 1 || v === -1).nullish(),
    // Ajustement negatif : la nature et le motif remplacent l'observation libre
    // dans le formulaire. Ils sont exiges ci-dessous pour ce seul cas.
    adjustNature: zod_1.z.enum(exports.ADJUST_NATURES).nullish(),
    adjustMotif: zod_1.z.string().trim().max(255).nullish(),
    // D20, decision 7 : jeton de confirmation d'un empietement sur stock reserve.
    // Absent ou invalide => l'ecriture est refusee (409) avec le detail du conflit.
    confirmToken: zod_1.z.string().max(4000).nullish(),
})
    .refine((v) => v.quantity > 0, { message: 'quantité > 0' })
    .superRefine((v, ctx) => {
    // Un ajustement negatif retire du stock : il doit etre qualifie. La cloture
    // d'inventaire, qui cree aussi des AJUSTEMENT negatifs en interne, ne passe
    // pas par ce schema et n'est donc pas concernee.
    if (v.type !== client_1.MoveTypeCode.AJUSTEMENT || v.sens !== -1)
        return;
    if (!v.adjustNature) {
        ctx.addIssue({
            code: zod_1.z.ZodIssueCode.custom,
            path: ['adjustNature'],
            message: 'La nature est obligatoire pour un ajustement négatif (PERTE, VOLE, REBUT, CASSE, AUCUN).',
        });
    }
    // La nature « AUCUN » designe un ajustement non qualifie : le motif devient
    // facultatif, la nature suffit alors a identifier la ligne. Pour les autres
    // natures (perte, vol, rebut, casse), le motif reste exige.
    if (v.adjustNature !== 'AUCUN' && !v.adjustMotif) {
        ctx.addIssue({
            code: zod_1.z.ZodIssueCode.custom,
            path: ['adjustMotif'],
            message: 'Le motif est obligatoire pour un ajustement négatif.',
        });
    }
});
exports.cancelSchema = zod_1.z.object({
    id: zod_1.z.bigint(),
});
/**
 * Annulation d'un mouvement. Deux confirmations distinctes peuvent etre exigees :
 *   - `linkConfirmToken` : le mouvement est lie a un pret/emprunt, une restitution,
 *     une validation de reservation ou un inventaire, et l'annulation va corriger
 *     ce document (ou le supprimer) ;
 *   - `confirmToken` : l'annulation retire du stock et peut generer un stock negatif
 *     ou empieter sur une reservation ACTIF (meme controle que la creation).
 * Les deux jetons sont signes et lies a l'operation ; le client peut donc en avoir
 * un, l'autre, ou les deux au moment du rejeu.
 */
exports.cancelMovementSchema = zod_1.z.object({
    confirmToken: zod_1.z.string().max(4000).nullish(),
    linkConfirmToken: zod_1.z.string().max(4000).nullish(),
});
/**
 * D20, decision 7 : la reactivation d'un mouvement qui retire du stock repasse par le
 * meme controle d'empietement que la creation, donc par le meme jeton signe. Absent
 * ou invalide => la reactivation est refusee (409) avec le detail du conflit.
 */
exports.reactivateSchema = zod_1.z.object({
    confirmToken: zod_1.z.string().max(4000).nullish(),
});
/**
 * Modification d'une ligne de mouvement DEJA ENREGISTREE (administrateur uniquement).
 *
 * Meme forme que la creation pour que le client renvoie la ligne complete, mais le
 * service verifie que les champs qui determinent le stock (type, sens, article,
 * quantite, lot, depot, emplacements) sont STRICTEMENT inchanges. Ils sont figes :
 * une correction ne doit pas etre traitee comme une nouvelle ecriture de stock.
 * `confirmToken` n'a donc plus d'effet sur la modification.
 */
exports.movementUpdateSchema = exports.movementSchema;
//# sourceMappingURL=movement.js.map