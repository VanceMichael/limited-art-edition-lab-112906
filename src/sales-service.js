/**
 * 销售方服务。
 *
 * 负责：
 * - 可售号的并发占用（两家渠道同时申请同一个号，只有一家能拿到成交资格）；
 * - 渠道/材料/异常校验，试制品一律不得作为限量正式件成交；
 * - 成交、订单与买家访问令牌（公开端不返回买家身份）；
 * - 损坏送回时销售经办员核对归属；
 * - 补制件发给已有买家不再收一份成交款。
 */
import { conflict, forbidden, notFound } from './errors.js';
import {
    CustodianType,
    OrderStatus,
    PieceKind,
    PieceStatus,
    PublicStatus,
    RecognitionKind,
    ReservationStatus,
    Role,
    SlotState,
    makeToken,
    requireRole,
} from './model.js';

export class SalesService {
    #store;
    #clock;

    constructor(store, clock = () => new Date().toISOString()) {
        this.#store = store;
        this.#clock = clock;
    }

    now() {
        return this.#clock();
    }

    /**
     * 占用可售号。对同一 pool+serial 加锁串行化：
     * 并发的第二家渠道会拿到 conflict，不能都获得对外成交资格。
     */
    async reserve(actor, input) {
        requireRole(actor, Role.SALES, '只有销售经办员可占用可售号');
        const { pieceId, channelId } = input;
        const piece = this.#requirePiece(pieceId);
        const lockKey = `sell:${piece.poolId}:${piece.serial}`;
        return this.#store.withLock(lockKey, () => {
            this.#assertSellable(piece, channelId);
            const existing = [...this.#store.reservations.values()].find(r =>
                r.pieceId === pieceId && r.status === ReservationStatus.ACTIVE);
            if (existing) {
                throw conflict(`版号 ${piece.serial} 已被渠道 ${existing.channelId} 占用`, { reservationId: existing.id });
            }
            const reservation = {
                id: this.#store.nextId('rsv'),
                pieceId,
                poolId: piece.poolId,
                serial: piece.serial,
                channelId,
                status: ReservationStatus.ACTIVE,
                createdAt: this.now(),
            };
            this.#store.reservations.set(reservation.id, reservation);
            return reservation;
        });
    }

    cancelReservation(actor, reservationId) {
        requireRole(actor, Role.SALES, '只有销售经办员可释放占用');
        const reservation = this.#store.reservations.get(reservationId);
        if (!reservation) throw notFound(`占用 ${reservationId} 不存在`);
        if (reservation.channelId !== actor.partyId) throw forbidden('只能释放本渠道的占用');
        if (reservation.status !== ReservationStatus.ACTIVE) throw conflict('该占用已结束');
        reservation.status = ReservationStatus.CANCELLED;
        reservation.cancelledAt = this.now();
        return reservation;
    }

    /** 成交：必须持有本渠道的有效占用。试制品永远走不到这里。 */
    async checkout(actor, input) {
        requireRole(actor, Role.SALES, '只有销售经办员可登记成交');
        const { reservationId, buyerId, price } = input;
        const reservation = this.#store.reservations.get(reservationId);
        if (!reservation) throw notFound(`占用 ${reservationId} 不存在`);
        if (reservation.channelId !== actor.partyId) throw forbidden('占用属于其他渠道');
        const lockKey = `sell:${reservation.poolId}:${reservation.serial}`;
        return this.#store.withLock(lockKey, () => {
            if (reservation.status !== ReservationStatus.ACTIVE) {
                throw conflict(`占用已处于 ${reservation.status}，不能成交`);
            }
            const piece = this.#requirePiece(reservation.pieceId);
            this.#assertSellable(piece, reservation.channelId);

            const order = {
                id: this.#store.nextId('order'),
                pieceId: piece.id,
                poolId: piece.poolId,
                serial: piece.serial,
                channelId: reservation.channelId,
                buyerId,
                price: price ?? null,
                status: OrderStatus.SETTLED,
                accessToken: makeToken(),
                createdAt: this.now(),
            };
            this.#store.orders.set(order.id, order);
            reservation.status = ReservationStatus.SETTLED;
            reservation.settledAt = this.now();
            reservation.orderId = order.id;

            piece.status = PieceStatus.SOLD;
            piece.saleOrderId = order.id;
            piece.custodian = { type: CustodianType.BUYER, partyId: buyerId, since: this.now() };
            this.#store.custodyEvents.push({
                id: this.#store.nextId('custody'),
                pieceId: piece.id,
                from: { type: CustodianType.FACILITY, partyId: 'stock' },
                to: { ...piece.custodian },
                by: actor.partyId,
                at: this.now(),
                note: '成交交付买家',
            });
            return order;
        });
    }

    /** 一步到位的占用+成交，保留与分步接口相同的锁语义。 */
    async sell(actor, input) {
        const reservation = await this.reserve(actor, input);
        return this.checkout(actor, {
            reservationId: reservation.id,
            buyerId: input.buyerId,
            price: input.price,
        });
    }

    /**
     * 销售经办员核对损坏件归属后才能受理送回。
     * 一张“已收到”的快递单只代表到达，不产生任何号码释放效果。
     */
    verifyReturnOwnership(actor, input) {
        requireRole(actor, Role.SALES, '归属核对由销售经办员执行');
        const { pieceId } = input;
        const piece = this.#requirePiece(pieceId);
        const order = piece.saleOrderId ? this.#store.orders.get(piece.saleOrderId) : null;
        if (!order) throw forbidden(`件 ${pieceId} 没有成交订单，不属售后受理范围`);
        if (![PieceStatus.SOLD, PieceStatus.IN_REWORK].includes(piece.status)) {
            throw conflict(`件 ${pieceId} 当前 ${piece.status}，不在可受理售后的状态`);
        }
        if (order.channelId !== actor.partyId) {
            throw forbidden(`件 ${pieceId} 属于成交渠道 ${order.channelId}，其他渠道无权核对归属`);
        }
        return {
            pieceId,
            orderId: order.id,
            channelId: order.channelId,
            buyerId: order.buyerId,
            serial: piece.serial,
            soldAt: order.createdAt,
            handledByChannel: order.channelId === actor.partyId,
        };
    }

    /** 渠道视角的订单查询（销售方可见本渠道订单）。 */
    ordersOfChannel(actor, channelId) {
        requireRole(actor, Role.SALES, '只有销售经办员可查渠道订单');
        if (actor.partyId !== channelId) throw forbidden('只能查本渠道订单');
        return [...this.#store.orders.values()].filter(o => o.channelId === channelId).map(o => ({ ...o }));
    }

    /** 可售性统一规则：异常未决、非在库、试制品、渠道未授权、材料不符都不可售。 */
    #assertSellable(piece, channelId) {
        const pool = this.#store.pools.get(piece.poolId);
        if (piece.kind === PieceKind.PROOF) {
            throw forbidden('宣传试制品不能凭订单改成限量正式件成交', { pieceId: piece.id });
        }
        if (piece.kind === PieceKind.REPLACEMENT) {
            throw forbidden('补制件只发给既有买家，不进入公开销售', { pieceId: piece.id });
        }
        if (piece.status !== PieceStatus.IN_STOCK) {
            throw conflict(`件 ${piece.id} 当前 ${piece.status}，不可售`);
        }
        if (!pool.allowedChannels.includes(channelId)) {
            throw forbidden(`渠道 ${channelId} 不在授权发行渠道 ${pool.allowedChannels.join('/')} 内`);
        }
        if (!pool.eligibleMaterials.includes(piece.material)) {
            throw forbidden('实际材料与授权材料不符，暂停成交');
        }
        const openIssues = this.#store.openAnomaliesFor(piece.id);
        if (openIssues.length > 0) {
            throw conflict(`件 ${piece.id} 存在未决异常，暂停成交`, { anomalyIds: openIssues.map(a => a.id) });
        }
        const slot = this.#store.getSlot(piece.poolId, piece.serial);
        if (!slot || slot.state !== SlotState.ACTIVE || slot.recognizedPieceId !== piece.id) {
            throw conflict(`版号 ${piece.serial} 的公开承认未落在该件上，不能成交`);
        }
    }

    /** 公开查验用的件摘要，绝不包含买家身份。 */
    publicPieceView(piece) {
        return {
            pieceId: piece.id,
            poolId: piece.poolId,
            serial: piece.serial,
            mark: piece.mark,
            material: piece.material,
            kind: piece.kind,
            publicStatus: this.publicStatusOf(piece),
        };
    }

    publicStatusOf(piece) {
        if (piece.kind === PieceKind.REPLACEMENT && !piece.replacedRecognizedAt) {
            return PublicStatus.UNCONFIRMED;
        }
        if (piece.status === PieceStatus.QC_FAILED || piece.wasteDisposition === 'unresolved') {
            return PublicStatus.UNCONFIRMED;
        }
        if (piece.status === PieceStatus.VOIDED) {
            return piece.kind === PieceKind.FORMAL ? PublicStatus.SUPERSEDED : PublicStatus.UNCONFIRMED;
        }
        const latest = [...this.#store.recognitionEvents].reverse().find(e => e.pieceId === piece.id);
        if (latest?.state === RecognitionKind.PENDING) return PublicStatus.UNCONFIRMED;
        if (latest?.state === RecognitionKind.SUPERSEDED) return PublicStatus.SUPERSEDED;
        return PublicStatus.VALID;
    }

    #requirePiece(pieceId) {
        const piece = this.#store.pieces.get(pieceId);
        if (!piece) throw notFound(`作品 ${pieceId} 不存在`);
        return piece;
    }
}
