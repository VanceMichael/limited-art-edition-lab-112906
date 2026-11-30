/**
 * 内存仓储 + 按键串行化的异步锁。
 *
 * 业务要求“两家渠道并发申请同一可售号时不能都拿到资格”：
 * 所有对同一版号的占用都经过 withLock(`sell:pool:serial`)，
 * Node 单线程内借助 Promise 链把并发申请排成确定性的先后顺序。
 */

/** 编号归一化：来源的 "01" 与系统槽位 "1" 视为同一版号，展示仍保留原始串。 */
export function normalizeSerial(serial) {
    return String(serial).trim().replace(/^0+(?=\d)/, '');
}

export class MemoryStore {
    constructor() {
        this.artworks = new Map();
        this.pools = new Map();
        this.slots = new Map(); // key: `${poolId}:${serial}`
        this.permits = new Map();
        this.batches = new Map();
        this.pieces = new Map();
        this.reservations = new Map();
        this.orders = new Map();
        this.reworkCases = new Map();
        this.voidCerts = new Map();
        this.anomalies = new Map();

        // 两类独立账本：实物转手 vs 号牌承认，必须分别可查。
        this.custodyEvents = [];
        this.recognitionEvents = [];

        this._lockTails = new Map();
        this._seq = 0;
    }
    nextId(prefix) {
        this._seq += 1;
        return `${prefix}-${this._seq}`;
    }

    slotKey(poolId, serial) {
        return `${poolId}:${normalizeSerial(serial)}`;
    }

    getSlot(poolId, serial) {
        return this.slots.get(this.slotKey(poolId, serial));
    }

    allSlotsOf(poolId) {
        return [...this.slots.values()].filter(slot => slot.poolId === poolId);
    }

    allPiecesOf(poolId) {
        return [...this.pieces.values()].filter(piece => piece.poolId === poolId);
    }

    findPieceByMark(mark) {
        return [...this.pieces.values()].find(piece => piece.mark === mark) ?? null;
    }

    openAnomaliesFor(pieceId) {
        return [...this.anomalies.values()]
            .filter(item => item.open && item.affectedPieces.includes(pieceId));
    }

    async withLock(key, worker) {
        // 每个键一条串行链。tail 只用于排队且永远不会变成 rejected，
        // 业务错误只通过本调用自己的 result promise 传播给调用方。
        const previous = this._lockTails.get(key) ?? Promise.resolve();
        let release;
        const gate = new Promise(resolve => {
            release = resolve;
        });
        this._lockTails.set(key, previous.then(() => gate, () => gate));
        await previous;
        try {
            return await worker();
        } finally {
            release();
        }
    }
}
