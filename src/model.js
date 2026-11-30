/**
 * 领域枚举与无外部依赖的小工具。
 * 状态机的约定集中在这里，服务层只做迁移，不另造字符串。
 */

export const Role = Object.freeze({
    ARTIST: 'artist',
    FACILITY: 'facility',
    SALES: 'salesclerk',
    CUSTOMER: 'customer',
    PUBLIC: 'public',
});

export const CustodianType = Object.freeze({
    ARTIST: 'artist',
    FACILITY: 'facility',
    CHANNEL: 'channel',
    BUYER: 'buyer',
});

export const PieceKind = Object.freeze({
    FORMAL: 'formal', // 限量正式件
    PROOF: 'proof', // 宣传试制品
    REPLACEMENT: 'replacement', // 补制件
    WASTE: 'waste', // 废件
});

export const PieceStatus = Object.freeze({
    SCHEDULED: 'scheduled', // 已排入生产承诺，尚无实物回报
    IN_STOCK: 'in-stock', // 质检通过、可售或待交付
    QC_FAILED: 'qc-failed', // 质检不达标，等待归还或明确处置
    SOLD: 'sold', // 已成交并在买家权益之下
    IN_REWORK: 'in-rework', // 返工在途
    VOIDED: 'voided', // 已凭有效作废凭据销毁/终结
});

export const WasteDisposition = Object.freeze({
    UNRESOLVED: 'unresolved', // 未完成归还或明确处置：继续占版额
    RETURNED: 'returned', // 已归还艺术方
    DESTROYED: 'destroyed', // 凭证据明确销毁
});

export const SlotState = Object.freeze({
    AVAILABLE: 'available', // 版额尚未投入生产
    SCHEDULED: 'scheduled', // 已被生产批占用
    ACTIVE: 'active', // 有被承认的实物对应此号
    PENDING_REPLACEMENT: 'pending-replacement', // 原件已作废，等待补制件认号
});

export const RecognitionKind = Object.freeze({
    PENDING: 'recognition-pending', // 实物已存在，但号牌尚不能承认
    RECOGNIZED: 'recognized', // 号牌承认于该实物
    SUPERSEDED: 'superseded', // 该实物的号牌承认已被替代
});

export const OrderStatus = Object.freeze({
    RESERVED: 'reserved',
    SETTLED: 'settled',
    IN_REWORK: 'in-rework',
    REPLACED: 'replaced',
    RETURNED: 'returned',
});

export const ReworkType = Object.freeze({
    REPAIR: 'repair', // 修复原件：编号与权益不变
    REPLACEMENT: 'replacement', // 补制替换：需作废凭据后才能认号
    FULL_RETURN: 'full-return', // 全部退货：销售承诺终结
});

export const ReworkStatus = Object.freeze({
    OPEN: 'open',
    AWAITING_VOID: 'awaiting-void',
    AWAITING_RECOGNITION: 'awaiting-recognition',
    COMPLETED: 'completed',
    CLOSED: 'closed',
});

export const VoidCertStatus = Object.freeze({
    PENDING: 'pending',
    CONFIRMED: 'confirmed',
    REJECTED: 'rejected',
});

export const PublicStatus = Object.freeze({
    VALID: 'valid', // 仍有效
    SUPERSEDED: 'superseded', // 已被替代
    UNCONFIRMED: 'unconfirmed', // 尚不能确认
});

export const AnomalyType = Object.freeze({
    DUPLICATE_SERIAL: 'duplicate-serial',
    DUPLICATE_MARK: 'duplicate-physical-mark',
    MATERIAL_MISMATCH: 'material-mismatch',
    PROOF_WITHOUT_PERMIT: 'proof-without-permit',
    PROOF_FORMAL_SALE: 'proof-formal-sale-blocked',
    REPLACEMENT_WITHOUT_ORIGINAL: 'replacement-without-original',
    VOID_EVIDENCE_INSUFFICIENT: 'void-evidence-insufficient',
});

export const ReservationStatus = Object.freeze({
    ACTIVE: 'active',
    SETTLED: 'settled',
    CANCELLED: 'cancelled',
});

function isActor(actor) {
    return Boolean(actor && typeof actor.partyId === 'string' && typeof actor.role === 'string');
}

export function requireRole(actor, roles, reason) {
    const allowed = Array.isArray(roles) ? roles : [roles];
    if (!isActor(actor) || !allowed.includes(actor.role)) {
        const err = new Error(reason ?? '当前角色无权执行该操作');
        err.code = 'forbidden';
        throw err;
    }
}

export function sameParty(actor, partyId) {
    return isActor(actor) && actor.partyId === partyId;
}

export function makeToken() {
    // 订单访问令牌：买家凭订单号+令牌查自己的订单，公开端永远拿不到它。
    return `tok_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}
