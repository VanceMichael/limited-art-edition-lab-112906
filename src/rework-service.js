/**
 * 返工服务：已卖件的三种承诺严格区分。
 *
 * - repair 修复原件：原销售权利与编号保持不变，修好后归还同一买家；
 * - replacement 补制替换：可先安排待确认重制，实物转手与号牌承认分别可查；
 *   原件没有已确认的作废凭据前，补制件不能取代公开的原件证明；
 *   替换件发给已有买家不再收一份成交款；
 * - full-return 全部退货：销售承诺终结，原件退回渠道/加工点库存，订单关闭。
 */
import { conflict, forbidden, invalid, notFound } from './errors.js';
import {
    CustodianType,
    OrderStatus,
    PieceKind,
    PieceStatus,
    ReworkStatus,
    ReworkType,
    Role,
    SlotState,
    requireRole,
} from './model.js';

export class ReworkService {
    #store;
    #clock;

    constructor(store, clock = () => new Date().toISOString()) {
        this.#store = store;
        this.#clock = clock;
    }

    now() {
        return this.#clock();
    }

    /** 受理送回：销售经办员核对归属后建返工案，并把实物 custody 移到加工点。 */
    openCase(actor, input) {
        requireRole(actor, Role.SALES, '返工受理由销售经办员发起');
        const { pieceId, type, facilityId, note = null } = input;
        if (!Object.values(ReworkType).includes(type)) throw invalid('返工类型必须是 repair/replacement/full-return');
        const piece = this.#requirePiece(pieceId);
        const order = piece.saleOrderId ? this.#store.orders.get(piece.saleOrderId) : null;
        if (!order) throw forbidden(`件 ${pieceId} 无成交订单，不能走售后返工`);
        if (order.channelId !== actor.partyId) throw forbidden('只有成交渠道可受理该件售后');
        if (piece.status !== PieceStatus.SOLD && piece.status !== PieceStatus.IN_REWORK) {
            throw conflict(`件 ${pieceId} 当前 ${piece.status}，不能受理返工`);
        }
        const alreadyOpen = [...this.#store.reworkCases.values()].find(c =>
            c.pieceId === pieceId && c.status !== ReworkStatus.COMPLETED && c.status !== ReworkStatus.CLOSED);
        if (alreadyOpen) throw conflict(`件 ${pieceId} 已有未结案返工 ${alreadyOpen.id}`);

        const reworkCase = {
            id: this.#store.nextId('rework'),
            pieceId,
            orderId: order.id,
            type,
            facilityId,
            channelId: actor.partyId,
            buyerId: order.buyerId,
            status: ReworkStatus.OPEN,
            note,
            replacementPieceId: null,
            voidCertId: null,
            openedAt: this.now(),
            closedAt: null,
        };
        this.#store.reworkCases.set(reworkCase.id, reworkCase);
        piece.status = PieceStatus.IN_REWORK;
        order.status = OrderStatus.IN_REWORK;

        this.#moveCustody(piece, { type: CustodianType.BUYER, partyId: order.buyerId },
            { type: CustodianType.FACILITY, partyId: facilityId }, actor, `返工送回（${type}）`);
        return reworkCase;
    }

    /** 修复完成：原件、原编号、原销售权利均不变，实物归还买家。 */
    completeRepair(actor, input) {
        requireRole(actor, Role.FACILITY, '修复完成由加工点回报');
        const { caseId, note = null } = input;
        const reworkCase = this.#requireCase(caseId);
        if (reworkCase.type !== ReworkType.REPAIR) throw invalid(`${caseId} 不是修复案`);
        if (reworkCase.status !== ReworkStatus.OPEN) throw conflict(`返工案已处于 ${reworkCase.status}`);
        const piece = this.#requirePiece(reworkCase.pieceId);
        if (piece.custodian?.partyId !== actor.partyId) throw forbidden('只有持件加工点可回报修复完成');

        this.#moveCustody(piece, piece.custodian,
            { type: CustodianType.BUYER, partyId: reworkCase.buyerId }, actor, '修复完成归还买家');
        piece.status = PieceStatus.SOLD;
        const order = this.#store.orders.get(reworkCase.orderId);
        order.status = OrderStatus.SETTLED;
        reworkCase.status = ReworkStatus.COMPLETED;
        reworkCase.closedAt = this.now();
        reworkCase.closeNote = note;
        // 注意：不新增号牌承认事件，原公开证明继续有效。
        return { reworkCase, piece };
    }

    /**
     * 补制案关联补制件（补制件由艺术方生产批另行安排、加工点逐件回报）。
     * 此时只建立关系，不承认号牌；买家也尚未取得替换件。
     */
    linkReplacement(actor, input) {
        requireRole(actor, [Role.SALES, Role.FACILITY], '补制关联由渠道或加工点登记');
        const { caseId, replacementPieceId } = input;
        const reworkCase = this.#requireCase(caseId);
        if (reworkCase.type !== ReworkType.REPLACEMENT) throw invalid(`${caseId} 不是补制案`);
        const replacement = this.#requirePiece(replacementPieceId);
        if (replacement.kind !== PieceKind.REPLACEMENT) throw invalid('关联件不是补制件');
        if (replacement.originalPieceId !== reworkCase.pieceId) throw invalid('补制件指向的原件与返工案不符');
        reworkCase.replacementPieceId = replacementPieceId;
        reworkCase.status = ReworkStatus.AWAITING_VOID;
        reworkCase.linkedAt = this.now();
        return reworkCase;
    }

    /**
     * 作废凭据两侧确认后，加工点把替换实物发给已有买家。
     * 不再收取成交款：这里不产生新订单，只登记实物转手。
     * 号牌承认是独立动作（WorkshopService.recognizeReplacement），时间点分别可查。
     */
    deliverReplacement(actor, input) {
        requireRole(actor, [Role.FACILITY, Role.SALES], '替换交付由实物负责方登记');
        const { caseId, note = null } = input;
        const reworkCase = this.#requireCase(caseId);
        if (reworkCase.type !== ReworkType.REPLACEMENT) throw invalid(`${caseId} 不是补制案`);
        if (!reworkCase.replacementPieceId) throw conflict('返工案尚未关联补制件');
        const original = this.#requirePiece(reworkCase.pieceId);
        if (original.status !== PieceStatus.VOIDED || !original.voidCertId) {
            throw conflict('原件尚无已确认作废凭据，替换件不能取代公开的原件证明');
        }
        const replacement = this.#requirePiece(reworkCase.replacementPieceId);
        if (replacement.custodian?.partyId !== actor.partyId) throw forbidden('只有当前持有替换件的负责方可交付');

        this.#moveCustody(replacement, replacement.custodian,
            { type: CustodianType.BUYER, partyId: reworkCase.buyerId }, actor, note ?? '替换件交付既有买家（不另收成交款）');
        reworkCase.deliveredAt = this.now();
        if (!reworkCase.status || reworkCase.status === ReworkStatus.AWAITING_VOID) {
            reworkCase.status = ReworkStatus.AWAITING_RECOGNITION;
        }
        return { reworkCase, replacement };
    }

    /** 替换号牌承认完成后关闭补制案，原订单迁移到替换件，买家权益连续。 */
    closeReplacement(actor, input) {
        requireRole(actor, [Role.SALES, Role.FACILITY], '补制结案由负责方登记');
        const { caseId } = input;
        const reworkCase = this.#requireCase(caseId);
        if (reworkCase.type !== ReworkType.REPLACEMENT) throw invalid(`${caseId} 不是补制案`);
        const replacement = this.#requirePiece(reworkCase.replacementPieceId);
        if (!replacement.replacedRecognizedAt) throw conflict('替换件号牌尚未承认，不能结案');
        const original = this.#requirePiece(reworkCase.pieceId);
        const order = this.#store.orders.get(reworkCase.orderId);

        replacement.saleOrderId = order.id;
        replacement.status = PieceStatus.SOLD;
        order.status = OrderStatus.REPLACED;
        order.replacedByPieceId = replacement.id;
        reworkCase.status = ReworkStatus.COMPLETED;
        reworkCase.closedAt = this.now();
        return { reworkCase, replacement, order };
    }

    /** 全部退货：销售承诺终结，原件回到渠道库存等待后续决定，订单关闭。 */
    completeFullReturn(actor, input) {
        requireRole(actor, Role.SALES, '全部退货由销售经办员结案');
        const { caseId, note = null } = input;
        const reworkCase = this.#requireCase(caseId);
        if (reworkCase.type !== ReworkType.FULL_RETURN) throw invalid(`${caseId} 不是全部退货案`);
        const piece = this.#requirePiece(reworkCase.pieceId);
        const order = this.#store.orders.get(reworkCase.orderId);

        this.#moveCustody(piece, piece.custodian,
            { type: CustodianType.CHANNEL, partyId: actor.partyId }, actor, note ?? '全部退货，实物退回渠道');
        piece.status = PieceStatus.IN_STOCK;
        piece.saleOrderId = null;
        order.status = OrderStatus.RETURNED;
        order.closedAt = this.now();
        reworkCase.status = ReworkStatus.CLOSED;
        reworkCase.closedAt = this.now();

        // 退货不销毁实物、不释放版号：版号仍由该件承载，回到可售库存。
        const slot = this.#store.getSlot(piece.poolId, piece.serial);
        if (slot && slot.state === SlotState.PENDING_REPLACEMENT) {
            slot.state = SlotState.ACTIVE;
            slot.recognizedPieceId = piece.id;
        }
        return { reworkCase, piece, order };
    }

    casesOfPiece(pieceId) {
        return [...this.#store.reworkCases.values()].filter(c => c.pieceId === pieceId).map(c => ({ ...c }));
    }

    listCases(filter = {}) {
        const { status = null, type = null } = filter;
        return [...this.#store.reworkCases.values()]
            .filter(c => (!status || c.status === status))
            .filter(c => (!type || c.type === type))
            .map(c => ({ ...c }));
    }

    /**
     * 买家订单视角：能否收回原件、实物在谁手中、待谁确认。
     * 仅凭 orderId + accessToken 访问，公开端拿不到该令牌。
     */
    customerView(input) {
        const { orderId, accessToken } = input;
        const order = this.#store.orders.get(orderId);
        if (!order || order.accessToken !== accessToken) throw forbidden('订单号或访问令牌不正确');
        const piece = this.#store.pieces.get(order.pieceId);
        const cases = [...this.#store.reworkCases.values()].filter(c => c.orderId === orderId);
        const activeCase = cases.find(c => ![ReworkStatus.COMPLETED, ReworkStatus.CLOSED].includes(c.status)) ?? null;

        let canRecoverOriginal = true;
        let awaiting = null;
        let currentCustodian = piece?.custodian ? { ...piece.custodian } : null;

        // 订单终态优先：已被补制取代或已全退货时，原件确定不可收回。
        if (order.status === OrderStatus.REPLACED || order.status === OrderStatus.RETURNED) {
            canRecoverOriginal = false;
        }
        const lastFinished = [...cases].reverse().find(c =>
            [ReworkStatus.COMPLETED, ReworkStatus.CLOSED].includes(c.status));

        if (activeCase) {
            if (activeCase.type === ReworkType.REPAIR) {
                canRecoverOriginal = true;
                awaiting = { party: activeCase.facilityId, action: 'repair-and-return' };
            } else if (activeCase.type === ReworkType.REPLACEMENT) {
                const original = this.#requirePiece(activeCase.pieceId);
                if (original.status === PieceStatus.VOIDED && original.voidCertId) {
                    canRecoverOriginal = false;
                    const replacement = activeCase.replacementPieceId ? this.#store.pieces.get(activeCase.replacementPieceId) : null;
                    awaiting = replacement?.replacedRecognizedAt
                        ? { party: activeCase.channelId, action: 'case-closing' }
                        : { party: replacement?.custodian?.partyId ?? activeCase.facilityId, action: 'replacement-recognition' };
                } else {
                    canRecoverOriginal = true;
                    awaiting = {
                        party: 'production-and-sales',
                        action: 'void-certificate-confirmation',
                        hint: '维修收件单不等于作废凭据',
                    };
                }
            } else if (activeCase.type === ReworkType.FULL_RETURN) {
                canRecoverOriginal = false;
                awaiting = { party: activeCase.channelId, action: 'return-settlement' };
            }
        }

        return {
            orderId,
            status: order.status,
            originalPiece: piece ? {
                pieceId: piece.id,
                serial: piece.serial,
                mark: piece.mark,
                pieceStatus: piece.status,
                custodian: currentCustodian,
            } : null,
            activeRework: activeCase ? {
                caseId: activeCase.id,
                type: activeCase.type,
                status: activeCase.status,
                canRecoverOriginal,
                awaiting,
                replacementPieceId: activeCase.replacementPieceId,
            } : null,
            canRecoverOriginal,
            finishedRework: lastFinished ? {
                caseId: lastFinished.id,
                type: lastFinished.type,
                status: lastFinished.status,
                closedAt: lastFinished.closedAt,
            } : null,
            history: cases.map(c => ({
                caseId: c.id,
                type: c.type,
                status: c.status,
                openedAt: c.openedAt,
                closedAt: c.closedAt,
            })),
        };
    }

    #moveCustody(piece, from, to, actor, note) {
        this.#store.custodyEvents.push({
            id: this.#store.nextId('custody'),
            pieceId: piece.id,
            from: from ? { ...from } : null,
            to: { ...to },
            by: actor.partyId,
            at: this.now(),
            note,
        });
        piece.custodian = { ...to, since: this.now() };
    }

    #requireCase(caseId) {
        const reworkCase = this.#store.reworkCases.get(caseId);
        if (!reworkCase) throw notFound(`返工案 ${caseId} 不存在`);
        return reworkCase;
    }

    #requirePiece(pieceId) {
        const piece = this.#store.pieces.get(pieceId);
        if (!piece) throw notFound(`作品 ${pieceId} 不存在`);
        return piece;
    }
}
