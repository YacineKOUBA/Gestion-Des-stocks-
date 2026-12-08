"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const bcryptjs_1 = __importDefault(require("bcryptjs"));
const client_1 = require("@prisma/client");
const prisma_1 = require("../prisma");
const parse_1 = require("../utils/parse");
const validators_1 = require("../validators");
const audit_1 = require("../utils/audit");
const permissions_1 = require("../middlewares/permissions");
const apiError_1 = require("../utils/apiError");
const router = (0, express_1.Router)();
router.use((0, permissions_1.requirePermission)('user:read'));
// Champs retournes au client : jamais le hash du mot de passe.
const userSelect = {
    id: true,
    login: true,
    displayName: true,
    roleId: true,
    isActive: true,
    createdAt: true,
    role: { select: { code: true, label: true } },
};
router.get('/', async (_req, res) => {
    const users = await prisma_1.prisma.user.findMany({
        select: userSelect,
        orderBy: { login: 'asc' },
    });
    res.json(users);
});
router.post('/', (0, permissions_1.requirePermission)('user:write'), async (req, res) => {
    const data = (0, parse_1.parse)(validators_1.userCreateSchema, req.body);
    const passwordHash = await bcryptjs_1.default.hash(data.password, 10);
    const user = await prisma_1.prisma.user.create({
        data: {
            login: data.login,
            passwordHash,
            displayName: data.displayName,
            roleId: data.roleId,
            createdBy: req.user.id,
        },
        select: userSelect,
    });
    // C4 : la creation d'un compte est aussi la creation de son secret.
    // userSelect n'expose jamais passwordHash, on note donc le fait, pas la valeur.
    await (0, audit_1.audit)(req.user.id, 'CREATION', 'user', String(user.id), {
        login: user.login,
        passwordSet: true,
    });
    res.status(201).json(user);
});
router.put('/:id', (0, permissions_1.requirePermission)('user:write'), async (req, res) => {
    const id = Number(req.params.id);
    const data = (0, parse_1.parse)(validators_1.userUpdateSchema, req.body);
    const before = await prisma_1.prisma.user.findUnique({ where: { id }, select: userSelect });
    if (!before)
        throw (0, apiError_1.notFound)('Utilisateur introuvable');
    if (id === req.user.id && data.isActive === false) {
        throw (0, apiError_1.badRequest)('Vous ne pouvez pas désactiver votre propre compte');
    }
    // Changement d'identifiant : on refuse un doublon en le nommant, plutot que de
    // laisser la contrainte d'unicite produire un 409 generique (« Doublon detecte »).
    const nouveauLogin = data.login;
    const loginChange = nouveauLogin !== undefined && nouveauLogin !== before.login;
    if (loginChange) {
        const dejaPris = await prisma_1.prisma.user.findFirst({
            where: { login: { equals: nouveauLogin, mode: 'insensitive' }, id: { not: id } },
            select: { id: true },
        });
        if (dejaPris) {
            throw (0, apiError_1.conflict)(`L'identifiant « ${nouveauLogin} » est déjà utilisé par un autre compte.`);
        }
    }
    const nouveauMotDePasse = data.password ?? '';
    const passwordChanged = nouveauMotDePasse.length > 0;
    const passwordHash = passwordChanged ? await bcryptjs_1.default.hash(nouveauMotDePasse, 10) : undefined;
    let user;
    try {
        user = await prisma_1.prisma.user.update({
            where: { id },
            data: {
                login: loginChange ? nouveauLogin : undefined,
                displayName: data.displayName ?? undefined,
                isActive: data.isActive ?? undefined,
                ...(passwordHash ? { passwordHash } : {}),
            },
            select: userSelect,
        });
    }
    catch (err) {
        if (err instanceof client_1.Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            throw (0, apiError_1.conflict)(`L'identifiant « ${nouveauLogin} » est déjà utilisé par un autre compte.`);
        }
        throw err;
    }
    // C4 : `before` et `after` utilisent userSelect, qui ne contient jamais
    // passwordHash : sans ce marqueur, un changement de mot de passe laisse une
    // trace d'audit identique a un simple renommage du libelle. On journalise le
    // FAIT du changement, jamais le mot de passe ni son hash.
    await (0, audit_1.audit)(req.user.id, 'MODIFICATION', 'user', String(id), {
        before,
        after: user,
        ...(passwordChanged ? { passwordChanged: true } : {}),
    });
    res.json(user);
});
/**
 * Suppression DEFINITIVE d'un compte, reservee a l'administrateur (`user:delete`).
 *
 * Meme garde-fou de tracabilite que pour les lots et les articles : un compte
 * n'est effacable que s'il n'a JAMAIS agi. Des qu'il est l'auteur d'un mouvement
 * ou d'une reservation, l'effacer detacherait l'historique de son auteur ; on
 * refuse alors en renvoyant vers la desactivation, qui conserve la trace.
 *
 * Deux protections supplementaires : on ne supprime pas son propre compte (on se
 * verrouillerait dehors) et on ne supprime pas le dernier administrateur actif
 * (plus personne ne pourrait gerer l'application).
 */
router.delete('/:id', (0, permissions_1.requirePermission)('user:delete'), async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
        throw (0, apiError_1.badRequest)('Identifiant invalide');
    }
    const user = await prisma_1.prisma.user.findUnique({ where: { id }, select: userSelect });
    if (!user)
        throw (0, apiError_1.notFound)('Utilisateur introuvable');
    if (id === req.user.id) {
        throw (0, apiError_1.badRequest)('Vous ne pouvez pas supprimer votre propre compte.');
    }
    if (user.role?.code === 'ADMIN') {
        const autresAdmins = await prisma_1.prisma.user.count({
            where: { id: { not: id }, isActive: true, role: { code: 'ADMIN' } },
        });
        if (autresAdmins === 0) {
            throw (0, apiError_1.conflict)('Suppression impossible : ce compte est le dernier administrateur actif. ' +
                'Créez ou réactivez un autre administrateur avant de le supprimer.');
        }
    }
    const [moves, movesCanceled, reservationsCreated, reservationsClosed, reservationsStaff] = await Promise.all([
        prisma_1.prisma.move.count({ where: { createdBy: id } }),
        prisma_1.prisma.move.count({ where: { canceledBy: id } }),
        prisma_1.prisma.reservation.count({ where: { createdBy: id } }),
        prisma_1.prisma.reservation.count({ where: { closedBy: id } }),
        prisma_1.prisma.reservation.count({ where: { staffId: id } }),
    ]);
    const activite = moves + movesCanceled + reservationsCreated + reservationsClosed + reservationsStaff;
    if (activite > 0) {
        const details = [
            moves ? `${moves} mouvement(s)` : null,
            movesCanceled ? `${movesCanceled} annulation(s)` : null,
            reservationsCreated ? `${reservationsCreated} réservation(s) créée(s)` : null,
            reservationsClosed ? `${reservationsClosed} réservation(s) clôturée(s)` : null,
            reservationsStaff ? `${reservationsStaff} réservation(s) comme personnel` : null,
        ]
            .filter(Boolean)
            .join(', ');
        throw (0, apiError_1.conflict)(`Suppression impossible : ce compte a déjà agi (${details}). ` +
            'Pour conserver la traçabilité, désactivez-le plutôt (compte inactif).');
    }
    await prisma_1.prisma.user.delete({ where: { id } });
    // Trace de la suppression : l'acteur est l'administrateur connecte, le compte
    // supprime est decrit dans `before` (login, nom, role) puisque la ligne disparait.
    await (0, audit_1.audit)(req.user.id, 'SUPPRESSION', 'user', String(id), { before: user });
    res.json({ id });
});
exports.default = router;
//# sourceMappingURL=users.js.map