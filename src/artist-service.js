/**
 * 艺术方（原作权利方）服务。
 *
 * 负责：
 * - 按原作授权登记版数、可发行材料与渠道；不同尺寸可共用一份限额；
 * - 宣传试制品的书面许可（许可之外不能生产，更不能转成限量正式件）；
 * - 接收加工点的印制安排（生产批）并保留承诺；
 * - 卷宗：发行批、实物标记、返工凭据分开发行。
 */
import { DomainError, invalid, notFound } from './errors.js';
import { normalizeSerial } from './store.js';
import {
    AnomalyType,
    PieceKind,
    PieceStatus,
    Role,
    SlotState,
    requireRole,
} from './model.js';

export class ArtistService {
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
     * 登记原作授权。poolPerFormat=false 时多个尺寸共用同一版额池（一份限额）。
     * 同一 family+format 重复登记会被拒绝，避免授权来源含糊。
     */
    registerEdition(actor, input) {
        requireRole(actor, Role.ARTIST, '只有艺术方可登记原作授权');
        const {
            artworkId, title, family, format, limit,
            eligibleMaterials, allowedChannels,
            poolPerFormat = true, sourceRef = null,
        } = input;

        if (!artworkId || !family || !format) throw invalid('缺少 artworkId/family/format');
        if (!Array.isArray(eligibleMaterials) || eligibleMaterials.length === 0) {
            throw invalid('授权必须声明至少一种可发行材料');
        }
        if (!Array.isArray(allowedChannels) || allowedChannels.length === 0) {
            throw invalid('授权必须声明至少一个发行渠道');
        }
        if (!Number.isInteger(limit) || limit < 0) throw invalid('limit 必须是非负整数');

        if (!this.#store.artworks.has(artworkId)) {
            this.#store.artworks.set(artworkId, {
                id: artworkId,
                title: title ?? artworkId,
                family,
                formats: [format],
                createdAt: this.now(),
            });
        } else {
            const artwork = this.#store.artworks.get(artworkId);
            if (artwork.family !== family) throw invalid('同一 artworkId 不能跨 family');
            if (!artwork.formats.includes(format)) artwork.formats.push(format);
        }

        const poolId = poolPerFormat
            ? `pool:${artworkId}:${family}:${format}`
            : `pool:${artworkId}:${family}`;
        let pool = this.#store.pools.get(poolId);
        if (pool) {
            // 同一池的后续登记只允许扩展材料/渠道，不得抬版数或改变 family。
            if (pool.family !== family) throw invalid('版额池 family 冲突');
            if (pool.limit !== limit) {
                throw invalid(`版额池 ${poolId} 已按 limit=${pool.limit} 登记，不能改额`);
            }
            for (const material of eligibleMaterials) {
                if (!pool.eligibleMaterials.includes(material)) pool.eligibleMaterials.push(material);
            }
            for (const channel of allowedChannels) {
                if (!pool.allowedChannels.includes(channel)) pool.allowedChannels.push(channel);
            }
            if (!pool.formats.includes(format)) pool.formats.push(format);
        } else {
            pool = {
                id: poolId,
                artworkId,
                family,
                formats: [format],
                limit,
                eligibleMaterials: [...eligibleMaterials],
                allowedChannels: [...allowedChannels],
                sharedAcrossFormats: !poolPerFormat,
                sourceRef,
                createdAt: this.now(),
            };
            this.#store.pools.set(poolId, pool);
            for (let serial = 1; serial <= limit; serial += 1) {
                const key = this.#store.slotKey(poolId, String(serial));
                this.#store.slots.set(key, {
                    key,
                    poolId,
                    serial: String(serial),
                    state: SlotState.AVAILABLE,
                    scheduledBatchId: null,
                    recognizedPieceId: null,
                    updatedAt: this.now(),
                });
            }
        }
        return { artworkId, poolId, limit, serials: pool.limit ? [...Array(pool.limit).keys()].map(n => String(n + 1)) : [] };
    }

    /**
     * 宣传试制品书面许可。只约束试制品本身：拿到许可也不能把试制品当正式件卖。
     */
    grantProofPermit(actor, input) {
        requireRole(actor, Role.ARTIST, '只有艺术方可签发试制品书面许可');
        const { poolId, quantity, writtenRef, note = null } = input;
        const pool = this.#requirePool(poolId);
        if (!Number.isInteger(quantity) || quantity <= 0) throw invalid('试制品许可数量必须为正整数');
        if (!writtenRef) throw invalid('试制品使用必须有书面许可凭据 writtenRef');
        const id = this.#store.nextId('permit');
        const permit = {
            id,
            poolId,
            quantity,
            writtenRef,
            note,
            grantedBy: actor.partyId,
            createdAt: this.now(),
        };
        this.#store.permits.set(id, permit);
        return permit;
    }

    permitsOf(poolId) {
        return [...this.#store.permits.values()].filter(p => p.poolId === poolId);
    }

    /**
     * 印制安排（生产批）。逐 serial 占版额，逐件生成生产承诺（piece，初始 scheduled）。
     * kind:
     *  - formal：必须命中池内版号，试制品许可不能用于正式件；
     *  - proof：必须有仍有余量的书面许可；
     *  - replacement：必须指向已售原件，安排时即建立“待确认重制”关系，
     *    实物何时转手、号牌何时承认分开记录。
     */
    scheduleBatch(actor, input) {
        requireRole(actor, Role.ARTIST, '印制安排由艺术方授权登记');
        const {
            poolId, facilityId, items, kind,
            permitId = null, originalPieceId = null, sourceRef = null,
        } = input;
        const pool = this.#requirePool(poolId);
        if (!Array.isArray(items) || items.length === 0) throw invalid('生产批至少包含一件');
        if (![PieceKind.FORMAL, PieceKind.PROOF, PieceKind.REPLACEMENT].includes(kind)) {
            throw invalid('生产批 kind 必须是 formal/proof/replacement');
        }

        let permit = null;
        let original = null;
        if (kind === PieceKind.PROOF) {
            if (!permitId) throw invalid('试制品生产必须引用书面许可 permitId');
            permit = this.#store.permits.get(permitId);
            if (!permit || permit.poolId !== poolId) throw invalid('试制品许可不存在或不属于该版额池');
            const used = [...this.#store.pieces.values()]
                .filter(p => p.poolId === poolId && p.kind === PieceKind.PROOF && p.permitId === permitId).length;
            if (used + items.length > permit.quantity) {
                throw invalid(`书面许可 ${permitId} 仅允许 ${permit.quantity} 件，已用 ${used} 件`);
            }
        }
        if (kind === PieceKind.REPLACEMENT) {
            if (!originalPieceId) throw invalid('补制件必须指明原件 originalPieceId');
            original = this.#store.pieces.get(originalPieceId);
            if (!original) throw invalid('原件不存在');
            if (original.kind !== PieceKind.FORMAL) throw invalid('只有正式件可以安排补制');
            // 跨池补制（来源记录错位）允许建立待确认承诺，异常在循环内随补制件挂账，
            // 不影响原件本身的可售性与公开证明。
            // 允许“待确认的重制”：原件尚未作废也可先排产，认号仍须等作废凭据确认。
            // 同一原件在途的重制只允许一份待确认承诺。
            const pending = [...this.#store.pieces.values()].find(p =>
                p.kind === PieceKind.REPLACEMENT &&
                p.originalPieceId === originalPieceId &&
                ![PieceStatus.VOIDED].includes(p.status) &&
                !p.replacedRecognizedAt);
            if (pending) throw invalid(`原件 ${originalPieceId} 已有待确认补制件 ${pending.id}`);
        }

        const batchId = this.#store.nextId('batch');
        const pieces = [];
        for (const item of items) {
            const { serial, plannedMaterial } = item;
            if (!plannedMaterial) throw invalid('每件印制安排必须声明 plannedMaterial');
            const piece = {
                id: this.#store.nextId('piece'),
                batchId,
                poolId,
                artworkId: pool.artworkId,
                serial: kind === PieceKind.PROOF ? serial ?? `proof-${this.#store.nextId('x')}` : serial,
                kind,
                permitId,
                originalPieceId,
                plannedMaterial,
                mark: null,
                material: null,
                status: PieceStatus.SCHEDULED,
                wasteDisposition: null,
                saleOrderId: null,
                custodian: null,
                voidCertId: null,
                voidedAt: null,
                replacedRecognizedAt: null,
                sourceRef: sourceRef ?? null,
                createdAt: this.now(),
            };

            if (kind === PieceKind.FORMAL) {
                const slot = this.#store.getSlot(poolId, serial);
                if (!slot) throw invalid(`版号 ${serial} 不在授权版额内`);
                if (slot.state !== SlotState.AVAILABLE) {
                    // 重号排产本身记为异常并阻断，已有的承诺不受影响。
                    this.#raiseAnomaly({
                        type: AnomalyType.DUPLICATE_SERIAL,
                        poolId,
                        serial,
                        pieces: [piece],
                        message: `版号 ${serial} 已处于 ${slot.state}，不能再次排入正式生产`,
                    });
                    throw new DomainError('duplicate-serial', `版号 ${serial} 不可再排产`, { poolId, serial });
                }
                slot.state = SlotState.SCHEDULED;
                slot.scheduledBatchId = batchId;
                slot.updatedAt = this.now();
            }
            if (kind === PieceKind.REPLACEMENT) {
                // 补制件不另占一份版额：它只在原件作废确认后承接同号。
                // 这里仅校验编号与原件一致，不触碰 slot 状态。
                if (normalizeSerial(piece.serial) !== normalizeSerial(original.serial)) {
                    this.#raiseAnomaly({
                        type: AnomalyType.DUPLICATE_SERIAL,
                        poolId,
                        serial,
                        pieces: [piece, original],
                        message: `补制件编号 ${serial} 与原件编号 ${original.serial} 不一致`,
                    });
                }
                if (original.poolId !== poolId) {
                    this.#raiseAnomaly({
                        type: AnomalyType.DUPLICATE_SERIAL,
                        poolId,
                        serial,
                        pieces: [piece],
                        message: `补制件所在版额池 ${poolId} 与原件池 ${original.poolId} 不一致，按待确认重制挂账`,
                    });
                }
            }
            this.#store.pieces.set(piece.id, piece);
            pieces.push(piece);
        }

        const batch = {
            id: batchId,
            poolId,
            facilityId,
            kind,
            permitId,
            originalPieceId,
            pieceIds: pieces.map(p => p.id),
            sourceRef,
            createdAt: this.now(),
        };
        this.#store.batches.set(batchId, batch);
        return { batch, pieces };
    }

    /** 艺术方视角：新一批里哪些版额真正可用（未被在途废件/未决异常占住）。 */
    availabilityFor(actor, poolId) {
        requireRole(actor, Role.ARTIST, '只有艺术方可查版额可用情况');
        const pool = this.#requirePool(poolId);
        const slots = this.#store.allSlotsOf(poolId);
        return slots.map(slot => {
            const occupyingPieces = this.#store.allPiecesOf(poolId)
                .filter(p => normalizeSerial(p.serial) === normalizeSerial(slot.serial) && p.status !== PieceStatus.VOIDED);
            const blockers = occupyingPieces.flatMap(p =>
                this.#store.openAnomaliesFor(p.id).map(a => a.type));
            const unresolvedWaste = occupyingPieces.some(p => p.wasteDisposition === 'unresolved');
            return {
                serial: slot.serial,
                slotState: slot.state,
                recognizedPieceId: slot.recognizedPieceId,
                occupyingPieces: occupyingPieces.map(p => p.id),
                unresolvedWaste,
                openAnomalies: [...new Set(blockers)],
                trulyAvailable: slot.state === SlotState.AVAILABLE
                    && blockers.length === 0
                    && !unresolvedWaste,
            };
        });
    }

    listAnomalies(_actor, filter = {}) {
        const { poolId = null, includeClosed = false } = filter;
        return [...this.#store.anomalies.values()]
            .filter(a => (includeClosed || a.open))
            .filter(a => (!poolId || a.poolId === poolId))
            .map(a => ({ ...a }));
    }

    /**
     * 艺术方卷宗，三个分区彼此独立：
     * issuanceBatches 发行批（授权+批文）、physicalMarks 实物标记、reworkEvidence 返工凭据。
     */
    dossierFor(actor, artworkId) {
        requireRole(actor, Role.ARTIST, '只有艺术方可调取卷宗');
        const artwork = this.#store.artworks.get(artworkId);
        if (!artwork) throw notFound(`原作 ${artworkId} 未登记`);
        const poolIds = [...this.#store.pools.values()].filter(p => p.artworkId === artworkId).map(p => p.id);
        const pieceIds = new Set([...this.#store.pieces.values()].filter(p => poolIds.includes(p.poolId)).map(p => p.id));

        return {
            artworkId,
            issuedAt: this.now(),
            issuanceBatches: [...this.#store.batches.values()].filter(b => poolIds.includes(b.poolId))
                .map(b => ({ ...b })),
            physicalMarks: this.#store.recognitionEvents
                .filter(e => pieceIds.has(e.pieceId))
                .map(e => ({ ...e })),
            reworkEvidence: [...this.#store.voidCerts.values()]
                .filter(c => pieceIds.has(c.pieceId))
                .map(c => ({ ...c })),
        };
    }

    getPool(poolId) {
        return this.#requirePool(poolId);
    }

    #requirePool(poolId) {
        const pool = this.#store.pools.get(poolId);
        if (!pool) throw notFound(`版额池 ${poolId} 不存在`);
        return pool;
    }

    #raiseAnomaly({ type, poolId, serial, pieces, message }) {
        const id = this.#store.nextId('anomaly');
        this.#store.anomalies.set(id, {
            id,
            type,
            poolId,
            serial: serial ?? null,
            affectedPieces: pieces.map(p => p.id),
            affectedBatches: [...new Set(pieces.map(p => p.batchId).filter(Boolean))],
            productionCommitment: pieces.map(p => ({
                pieceId: p.id,
                batchId: p.batchId ?? null,
                serial: p.serial,
                kind: p.kind,
                plannedMaterial: p.plannedMaterial,
            })),
            message,
            open: true,
            openedAt: this.now(),
            closedAt: null,
        });
    }
}
