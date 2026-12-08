"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.lotStocks = lotStocks;
exports.isLotExhausted = isLotExhausted;
const client_1 = require("@prisma/client");
const prisma_1 = require("../prisma");
const decimal_1 = require("./decimal");
/**
 * Soldes de plusieurs lots en une seule requete, calcules par lot ET par entrepot /
 * emplacement quand on le souhaite. Le solde d'un lot neuf sans mouvement est zero.
 */
async function lotStocks(lotIds, client = prisma_1.prisma) {
    const out = new Map();
    if (lotIds.length === 0)
        return out;
    for (const id of lotIds) {
        out.set(id, { quantity: new client_1.Prisma.Decimal(0), sortiQty: new client_1.Prisma.Decimal(0), lastExitAt: null });
    }
    const moves = await client.move.findMany({
        where: { status: 'ACTIF', lotId: { in: lotIds } },
        select: { lotId: true, quantity: true, sens: true, movementDate: true, type: { select: { code: true } } },
    });
    for (const m of moves) {
        if (m.lotId == null)
            continue;
        const cur = out.get(m.lotId) ?? {
            quantity: new client_1.Prisma.Decimal(0),
            sortiQty: new client_1.Prisma.Decimal(0),
            lastExitAt: null,
        };
        const q = (0, decimal_1.dec)(m.quantity);
        cur.quantity = cur.quantity.add(q.mul(m.sens));
        if (m.sens < 0 && m.type.code === 'SORTIE') {
            cur.sortiQty = cur.sortiQty.add(q);
            if (!cur.lastExitAt || m.movementDate > cur.lastExitAt)
                cur.lastExitAt = m.movementDate;
        }
        out.set(m.lotId, cur);
    }
    return out;
}
/**
 * Un lot est epuise des que son solde ACTIF est exactement ZERO, qu'il ait deja ete
 * mouvemente ou non. On le masque des listes et des selecteurs par defaut ; le filtre
 * `includeExhausted` permet de le revoir, notamment pour le supprimer.
 *
 * Les operations qui font ENTRER du stock demandent explicitement les lots epuises :
 * un lot neuf a zero doit pouvoir etre choisi pour sa premiere reception.
 *
 * Un solde NEGATIF n'est jamais masque : c'est une anomalie de donnees qui doit rester
 * visible pour etre corrigee.
 */
function isLotExhausted(stock) {
    return !!stock && stock.quantity.equals(0);
}
//# sourceMappingURL=lotStock.js.map