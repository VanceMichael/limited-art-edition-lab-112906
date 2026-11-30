/**
 * 加工点服务。
 *
 * 负责：
 * - 收到印制安排后逐件回报物理标记（mark）与质检结论；
 * - 重号、材料不符、物理标记冲突时指出受影响的具体作品与生产承诺；
 * - 废件未完成归还或明确处置前继续占版额；
 * - 作废凭据由持物负责方发起，生产侧与销售侧分别核对编号与交付对象，
 *   仅凭“已收到”的维修快递单（intake）不能释放限量号码；
 * - 实物转手（custody 账本）与号牌承认（recognition 账本）分别记录。
 */
import { conflict, forbidden, invalid, notFound } from './errors.js';
import { normalizeSerial } from './store.js';
import {
    AnomalyType,
    CustodianType,
    PieceKind,
    PieceStatus,
    RecognitionKind,
    Role,
    SlotState,
    VoidCertStatus,
    WasteDisposition,
    requireRole,
} from './model.js';

export class WorkshopService {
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
     * 逐件回报：物理标记 + 实际材料 + 质检结论。
     * 检测类问题不直接抛掉整批，而是落异常并把该件置为 qc-failed：
     * 其他编号依据完整的件仍可照常卖出。
     */
    reportImpression(actor, input) {
        requireRole(actor, Role.FACILITY, '只有加工点可回报物理标记与质检');
        const { pieceId, mark, material, passed, note = null } = input;
        const piece = this.#requirePiece(pieceId);
        const batch = this.#store.batches.get(piece.batchId);
        if (!batch) throw notFound(`生产批 ${piece.batchId} 缺失`);
        if (batch.facilityId !== actor.partyId) {
            throw forbidden('只有承接该批的加工点可回报此件');
        }
        if (piece.status !== PieceStatus.SCHEDULED && piece.status !== PieceStatus.QC_FAILED) {
            throw conflict(`件 ${pieceId} 当前状态 ${piece.status}，不能再回报印制结果`);
        }
        if (!mark || typeof mark !== 'string') throw invalid('必须回报真实物理标记 mark');
        if (!material) throw invalid('必须回报实际材料 material');

        const pool = this.#store.pools.get(piece.poolId);
        const issues = [];

        // 材料不符：实际材料不在授权材料清单内。
        if (!pool.eligibleMaterials.includes(material)) {
            issues.push(this.#openAnomaly({
                type: AnomalyType.MATERIAL_MISMATCH,
                pool: piece.poolId,
                serial: piece.serial,
                pieces: [piece],
                message: `实际材料 ${material} 不在授权材料 ${pool.eligibleMaterials.join('/')} 内`,
                detail: { expected: pool.eligibleMaterials, actual: material },
            }));
        }

        // 物理标记必须全局唯一；异常阻断后回报的问题件，已认号的原持有人在详情中留痕但不受牵连。
        const markHolder = this.#store.findPieceByMark(mark);
        if (markHolder && markHolder.id !== piece.id) {
            issues.push(this.#openAnomaly({
                type: AnomalyType.DUPLICATE_MARK,
                pool: piece.poolId,
                serial: piece.serial,
                pieces: [piece],
                message: `物理标记 ${mark} 与已认号作品 ${markHolder.id} 冲突，阻断当前件`,
                detail: { mark, otherPieceId: markHolder.id, referencePieceId: markHolder.id },
            }));
        }

        if (piece.kind === PieceKind.FORMAL) {
            const twin = [...this.#store.pieces.values()].find(other =>
                other.id !== piece.id &&
                other.poolId === piece.poolId &&
                normalizeSerial(other.serial) === normalizeSerial(piece.serial) &&
                other.kind === PieceKind.FORMAL);
            if (twin) {
                issues.push(this.#openAnomaly({
                    type: AnomalyType.DUPLICATE_SERIAL,
                    pool: piece.poolId,
                    serial: piece.serial,
                    pieces: [piece],
                    message: `检测到重号：版号 ${piece.serial} 已由作品 ${twin.id} 认号，阻断当前件`,
                    detail: { serial: piece.serial, referencePieceId: twin.id },
                }));
            }
        }

        if (piece.kind === PieceKind.PROOF && !piece.permitId) {
            issues.push(this.#openAnomaly({
                type: AnomalyType.PROOF_WITHOUT_PERMIT,
                pool: piece.poolId,
                serial: piece.serial,
                pieces: [piece],
                message: '试制品缺少书面许可依据',
            }));
        }

        if (piece.kind === PieceKind.REPLACEMENT && !piece.originalPieceId) {
            issues.push(this.#openAnomaly({
                type: AnomalyType.REPLACEMENT_WITHOUT_ORIGINAL,
                pool: piece.poolId,
                serial: piece.serial,
                pieces: [piece],
                message: '补制件没有可追溯的原件',
            }));
        }

        piece.mark = mark;
        piece.material = material;
        piece.inspectedBy = actor.partyId;
        piece.inspectedAt = this.now();
        piece.inspectionNote = note;

        if (!passed || (issues.length > 0 && piece.kind !== PieceKind.REPLACEMENT)) {
            piece.status = PieceStatus.QC_FAILED;
            piece.wasteDisposition = WasteDisposition.UNRESOLVED;
            // 未完成归还或明确处置的废件：版额保持占用，不释放。
            if (piece.kind === PieceKind.FORMAL) {
                const slot = this.#store.getSlot(piece.poolId, piece.serial);
                if (slot && slot.state === SlotState.AVAILABLE) slot.state = SlotState.SCHEDULED;
            }
            this.#setCustody(piece, { type: CustodianType.FACILITY, partyId: actor.partyId }, actor, '质检异常留厂待处置');
        } else {
            // 质检通过的件统一入加工点保管；号牌承认按件类型分别处理。
            this.#setCustody(piece, { type: CustodianType.FACILITY, partyId: actor.partyId }, actor, '质检入库');
            if (piece.kind === PieceKind.PROOF) {
                // 试制品入库但永远不占正式版号、不可作为正式件成交。
                piece.status = PieceStatus.IN_STOCK;
            } else if (piece.kind === PieceKind.REPLACEMENT) {
                // 实物已在，但在原件作废确认前号牌“尚不能确认”。
                piece.status = PieceStatus.IN_STOCK;
                const original = this.#store.pieces.get(piece.originalPieceId);
                const originalVoided = original?.status === PieceStatus.VOIDED && Boolean(original.voidCertId);
                this.#appendRecognition({
                    piece,
                    state: originalVoided ? RecognitionKind.RECOGNIZED : RecognitionKind.PENDING,
                    actor,
                    note: originalVoided ? '原件已作废，补制件认号' : '待原件作废凭据确认',
                });
            } else {
                piece.status = PieceStatus.IN_STOCK;
                const slot = this.#store.getSlot(piece.poolId, piece.serial);
                if (slot) {
                    slot.state = SlotState.ACTIVE;
                    slot.recognizedPieceId = piece.id;
                    slot.updatedAt = this.now();
                }
                this.#appendRecognition({ piece, state: RecognitionKind.RECOGNIZED, actor, note: '正式件质检通过认号' });
            }
        }

        return { piece, anomalies: issues };
    }

    /**
     * 废件处置。只有归还艺术方或凭证据销毁才能解除占用；
     * 仅声明“还在处理”保持 unresolved，继续占版额。
     */
    disposeWaste(actor, input) {
        requireRole(actor, Role.FACILITY, '废件处置由加工点回报');
        const { pieceId, disposition, evidenceRef = null, note = null } = input;
        const piece = this.#requirePiece(pieceId);
        if (![PieceStatus.QC_FAILED].includes(piece.status)) {
            throw conflict(`件 ${pieceId} 不是质检废件，当前 ${piece.status}`);
        }
        if (![WasteDisposition.RETURNED, WasteDisposition.DESTROYED].includes(disposition)) {
            throw invalid('废件必须明确为 returned（归还）或 destroyed（销毁）');
        }
        if (disposition === WasteDisposition.DESTROYED && !evidenceRef) {
            throw invalid('销毁废件必须附处置证据 evidenceRef');
        }
        piece.wasteDisposition = disposition;
        piece.wasteEvidenceRef = evidenceRef;
        piece.wasteNote = note;
        piece.disposedAt = this.now();
        piece.disposedBy = actor.partyId;

        // 正式版号废件：实物已终结，版号回到待发行池，等待下一次有依据的生产。
        if (piece.kind === PieceKind.FORMAL) {
            const slot = this.#store.getSlot(piece.poolId, piece.serial);
            if (slot) {
                slot.state = SlotState.AVAILABLE;
                slot.scheduledBatchId = null;
                if (slot.recognizedPieceId === piece.id) slot.recognizedPieceId = null;
                slot.updatedAt = this.now();
            }
            piece.status = PieceStatus.VOIDED;
            piece.voidedAt = this.now();
            this.#appendRecognition({ piece, state: RecognitionKind.SUPERSEDED, actor, note: '废件处置，版号释放' });
        }
        return piece;
    }

    /** 待处置废件清单：这些件仍在占“可能在外流通”的版额。 */
    unresolvedWaste(actor, poolId = null) {
        requireRole(actor, [Role.FACILITY, Role.ARTIST], '仅加工点/艺术方可查废件占用');
        return [...this.#store.pieces.values()]
            .filter(p => (!poolId || p.poolId === poolId))
            .filter(p => p.wasteDisposition === WasteDisposition.UNRESOLVED)
            .map(p => ({ ...p }));
    }

    /**
     * 持物负责方发起作废凭据。
     * 维修收件（intake）观察不是作废证据：调用方必须给出 disposal 类证据。
     * 凭据建立后处于 pending，需要生产侧与销售侧分别核对。
     */
    submitVoidCertificate(actor, input) {
        requireRole(actor, [Role.FACILITY, Role.SALES], '作废凭据由实物负责方（加工点或销售方）提交');
        const { pieceId, evidenceType, evidenceRef, note = null } = input;
        const piece = this.#requirePiece(pieceId);
        if (!piece.custodian || piece.custodian.partyId !== actor.partyId) {
            throw forbidden('只有当前持有该实物的负责方可提交作废凭据');
        }
        if (!evidenceRef) throw invalid('作废凭据必须附证据编号 evidenceRef');
        if (evidenceType === 'intake' || evidenceType === 'repair-receipt' || evidenceType === 'courier-receipt') {
            throw invalid('“已收到”的维修/快递单不能作为作废凭据');
        }
        if (!['destruction', 'irreparable-disposal', 'observed-void'].includes(evidenceType)) {
            throw invalid('evidenceType 必须是 destruction/irreparable-disposal/observed-void');
        }

        const id = this.#store.nextId('void');
        const cert = {
            id,
            pieceId,
            poolId: piece.poolId,
            serial: piece.serial,
            submittedBy: actor.partyId,
            submitterRole: actor.role,
            evidenceType,
            evidenceRef,
            note,
            status: VoidCertStatus.PENDING,
            productionCheck: null,
            salesCheck: null,
            handoverTarget: piece.custodian,
            createdAt: this.now(),
            confirmedAt: null,
        };
        this.#store.voidCerts.set(id, cert);
        piece.pendingVoidCertId = id;
        return cert;
    }

    /**
     * 两侧核对：核对编号与交付对象。
     * 生产侧、销售侧各自只能签自己的那一栏；两栏齐全才确认并释放号码。
     */
    confirmVoidCertificate(actor, input) {
        requireRole(actor, [Role.FACILITY, Role.SALES], '作废凭据由生产与销售两侧分别核对');
        const { certId, note = null } = input;
        const cert = this.#store.voidCerts.get(certId);
        if (!cert) throw notFound(`作废凭据 ${certId} 不存在`);
        if (cert.status !== VoidCertStatus.PENDING) throw conflict(`凭据已处于 ${cert.status}`);
        const piece = this.#requirePiece(cert.pieceId);

        const sign = { by: actor.partyId, at: this.now(), note, serial: piece.serial, handoverTarget: cert.handoverTarget };
        if (actor.role === Role.FACILITY) {
            if (cert.productionCheck) throw conflict('生产侧已核对过该凭据');
            cert.productionCheck = sign;
        } else {
            if (cert.salesCheck) throw conflict('销售侧已核对过该凭据');
            cert.salesCheck = sign;
        }

        if (cert.productionCheck && cert.salesCheck) {
            cert.status = VoidCertStatus.CONFIRMED;
            cert.confirmedAt = this.now();
            this.#applyConfirmedVoid(piece, cert, actor);
        }
        return cert;
    }

    rejectVoidCertificate(actor, input) {
        requireRole(actor, [Role.FACILITY, Role.SALES], '作废凭据由生产与销售两侧核对');
        const { certId, reason } = input;
        const cert = this.#store.voidCerts.get(certId);
        if (!cert) throw notFound(`作废凭据 ${certId} 不存在`);
        if (cert.status !== VoidCertStatus.PENDING) throw conflict(`凭据已处于 ${cert.status}`);
        cert.status = VoidCertStatus.REJECTED;
        cert.rejectedBy = actor.partyId;
        cert.rejectedAt = this.now();
        cert.rejectReason = reason ?? null;
        const piece = this.#store.pieces.get(cert.pieceId);
        if (piece?.pendingVoidCertId === certId) piece.pendingVoidCertId = null;
        this.#openAnomaly({
            type: AnomalyType.VOID_EVIDENCE_INSUFFICIENT,
            pool: cert.poolId,
            serial: cert.serial,
            pieces: [piece].filter(Boolean),
            message: `作废凭据 ${certId} 被驳回：${reason ?? '证据不足'}`,
        });
        return cert;
    }

    /** 作废确认后的统一迁移：原件终结，版号进入待补制认号，关联补制件若已在库则可认号。 */
    #applyConfirmedVoid(piece, cert, actor) {
        piece.status = PieceStatus.VOIDED;
        piece.voidCertId = cert.id;
        piece.voidedAt = this.now();
        piece.pendingVoidCertId = null;

        this.#appendRecognition({ piece, state: RecognitionKind.SUPERSEDED, actor, note: `作废凭据 ${cert.id} 确认，原件号牌失效` });

        const slot = this.#store.getSlot(piece.poolId, piece.serial);
        if (slot) {
            slot.state = SlotState.PENDING_REPLACEMENT;
            if (slot.recognizedPieceId === piece.id) slot.recognizedPieceId = null;
            slot.updatedAt = this.now();
        }

        // 已在库等待的补制件：现在具备认号前提，但认号动作仍单独留痕。
        const waiting = [...this.#store.pieces.values()].find(p =>
            p.kind === PieceKind.REPLACEMENT &&
            p.originalPieceId === piece.id &&
            p.status === PieceStatus.IN_STOCK &&
            !p.replacedRecognizedAt);
        if (waiting) waiting.voidReadyAt = this.now();
    }

    /**
     * 承认补制件号牌。前提：原件有已确认的作废凭据。
     * 由补制件当前负责方签认（通常是交付渠道/加工点），动作与实物转手分开。
     */
    recognizeReplacement(actor, input) {
        requireRole(actor, [Role.FACILITY, Role.SALES], '替代认号由对应实物的负责方提交');
        const { pieceId, note = null } = input;
        const piece = this.#requirePiece(pieceId);
        if (piece.kind !== PieceKind.REPLACEMENT) throw invalid('该件不是补制件');
        if (piece.replacedRecognizedAt) throw conflict('补制件号牌已承认');
        if (!piece.custodian || piece.custodian.partyId !== actor.partyId) {
            throw forbidden('只有当前持有补制件的负责方可签认号牌');
        }
        const original = this.#store.pieces.get(piece.originalPieceId);
        if (!original || original.status !== PieceStatus.VOIDED || !original.voidCertId) {
            throw conflict('原件缺少已确认的作废凭据，补制件不能取代公开的原件证明');
        }
        const cert = this.#store.voidCerts.get(original.voidCertId);
        if (!cert || cert.status !== VoidCertStatus.CONFIRMED) {
            throw conflict('作废凭据未经生产与销售两侧确认');
        }

        piece.replacedRecognizedAt = this.now();
        piece.recognizedBy = actor.partyId;
        const slot = this.#store.getSlot(piece.poolId, piece.serial);
        if (slot) {
            slot.state = SlotState.ACTIVE;
            slot.recognizedPieceId = piece.id;
            slot.updatedAt = this.now();
        }
        this.#appendRecognition({
            piece,
            state: RecognitionKind.RECOGNIZED,
            actor,
            note: note ?? `补制件经作废凭据 ${cert.id} 后认号`,
            supersedesPieceId: original.id,
        });
        return piece;
    }

    /** 实物转手登记：只改变谁持有实物，不动号牌承认状态。 */
    transferCustody(actor, input) {
        requireRole(actor, [Role.FACILITY, Role.SALES, Role.ARTIST], '实物转手由负责方登记');
        const { pieceId, toCustodian, note = null } = input;
        const piece = this.#requirePiece(pieceId);
        if (!piece.custodian || piece.custodian.partyId !== actor.partyId) {
            throw forbidden('只有当前持有方可转出该实物');
        }
        if (!toCustodian?.type || !toCustodian.partyId) throw invalid('目标保管方必须含 type 与 partyId');
        this.#setCustody(piece, toCustodian, actor, note ?? '实物转手');
        return piece;
    }

    custodyTrail(pieceId) {
        return this.#store.custodyEvents.filter(e => e.pieceId === pieceId).map(e => ({ ...e }));
    }

    recognitionTrail(pieceId = null) {
        return this.#store.recognitionEvents
            .filter(e => !pieceId || e.pieceId === pieceId)
            .map(e => ({ ...e }));
    }

    #setCustody(piece, toCustodian, actor, note) {
        const from = piece.custodian ? { ...piece.custodian } : null;
        piece.custodian = { ...toCustodian, since: this.now() };
        this.#store.custodyEvents.push({
            id: this.#store.nextId('custody'),
            pieceId: piece.id,
            from,
            to: { ...toCustodian },
            by: actor.partyId,
            at: this.now(),
            note,
        });
    }

    #appendRecognition({ piece, state, actor, note, supersedesPieceId = null }) {
        this.#store.recognitionEvents.push({
            id: this.#store.nextId('recog'),
            pieceId: piece.id,
            poolId: piece.poolId,
            serial: piece.serial,
            mark: piece.mark,
            state,
            supersedesPieceId,
            by: actor?.partyId ?? 'system',
            at: this.now(),
            note,
        });
    }

    #openAnomaly({ type, pool, serial, pieces, message, detail = null }) {
        const id = this.#store.nextId('anomaly');
        const anomaly = {
            id,
            type,
            poolId: pool,
            serial: serial ?? null,
            affectedPieces: pieces.map(p => p.id),
            affectedBatches: [...new Set(pieces.map(p => p.batchId).filter(Boolean))],
            productionCommitment: pieces.map(p => ({
                pieceId: p.id,
                batchId: p.batchId ?? null,
                serial: p.serial,
                kind: p.kind,
                plannedMaterial: p.plannedMaterial,
                material: p.material ?? null,
            })),
            detail,
            message,
            open: true,
            openedAt: this.now(),
            closedAt: null,
        };
        this.#store.anomalies.set(id, anomaly);
        return anomaly;
    }

    #requirePiece(pieceId) {
        const piece = this.#store.pieces.get(pieceId);
        if (!piece) throw notFound(`作品 ${pieceId} 不存在`);
        return piece;
    }
}
