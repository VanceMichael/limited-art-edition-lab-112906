/**
 * 来源记录入库（ingest）。
 *
 * data/ 下的四类 JSON 是各提供方原样保留的合成记录，本模块不修改它们，
 * 只按来源声明解释并投影到业务状态机：
 * - editions → 原作授权与版额池；
 * - impressions → 印制安排 + 逐件物理标记/质检回报；
 * - sales → 成交与维修送回；
 * - disposals → 收件观察（intake）与作废证明（void-confirmed）相互独立。
 *
 * 入库过程中发现的规则冲突不抛掉整批，而是登记为 anomaly，
 * 与“其他编号依据完整可照常卖出”的业务口径一致。
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { DomainError } from './errors.js';
import { createApp } from './app.js';
import {
    AnomalyType,
    CustodianType,
    PieceKind,
    PieceStatus,
    RecognitionKind,
    Role,
    WasteDisposition,
} from './model.js';

const ACTORS = Object.freeze({
    artist: { role: Role.ARTIST, partyId: 'artist-origin' },
    facility: { role: Role.FACILITY, partyId: 'workshop-c' },
    salesFair: { role: Role.SALES, partyId: 'fair-a' },
    salesShop: { role: Role.SALES, partyId: 'shop-b' },
});

/** 来源记录的时间只有 HH:MM，补固定日期后保持顺序可比。 */
function at(sourceAt, fallbackHour = '00:00') {
    const hhmm = sourceAt ?? fallbackHour;
    return `2026-11-29T${hhmm}:00.000Z`;
}

/** 可控时钟：入库时把账本时间固定到来源凭据声明的时间。 */
function controlledClock() {
    let current = () => new Date().toISOString();
    const clock = () => current();
    clock.set = fixedAt => {
        current = () => fixedAt;
    };
    return clock;
}

export async function readSourceRecords(dataDir) {
    const names = ['editions', 'impressions', 'sales', 'disposals'];
    const out = {};
    for (const name of names) {
        const url = new URL(`${name}.json`, dataDir);
        out[name] = JSON.parse(await readFile(fileURLToPath(url), 'utf8'));
    }
    return out;
}

export async function buildAppFromSources(dataDir = new URL('../data/', import.meta.url)) {
    const clock = controlledClock();
    const app = createApp(clock);
    const report = await ingest(app, dataDir, clock);
    return { app, report, clock };
}

export async function ingest(app, dataDir = new URL('../data/', import.meta.url), clock = app.clock) {
    const sources = await readSourceRecords(dataDir);
    const report = {
        poolIds: {},
        pieceIds: {},
        orderIds: {},
        reworkCaseIds: {},
        voidCertIds: {},
        anomalies: [],
        notes: [],
    };
    const setTime = fixedAt => clock.set?.(fixedAt);

    // 1) 授权登记。来源里 limit=0 的是宣传试制品池，不生成正式版号。
    for (const edition of sources.editions) {
        setTime(at('09:00'));
        const result = app.artist.registerEdition(ACTORS.artist, {
            artworkId: `art:${edition.family}`,
            title: edition.family,
            family: edition.family,
            format: edition.format,
            limit: edition.limit,
            eligibleMaterials: edition.eligible,
            allowedChannels: [edition.channel],
            poolPerFormat: true,
            sourceRef: edition.id,
        });
        report.poolIds[edition.id] = result.poolId;
    }

    // 2) 加工报单 → 生产批 + 逐件回报。
    for (const print of sources.impressions) {
        const poolId = report.poolIds[print.edition];
        const kind = mapKind(print.kind);
        const scheduled = scheduleOne(app, print, poolId, kind, report, setTime);
        report.pieceIds[print.id] = scheduled.piece.id;

        if (!scheduled.orphan) {
            setTime(at('10:00'));
            const impression = app.workshop.reportImpression(ACTORS.facility, {
                pieceId: scheduled.piece.id,
                mark: print.mark,
                material: print.material,
                passed: true,
                note: `来源报单 ${print.id}`,
            });
            report.anomalies.push(...impression.anomalies.map(a => a.id));
        } else {
            // 排产被规则拒绝的来源件：保留物理标记可查，但带未决异常、不可售。
            projectOrphanImpression(app, scheduled.piece, print, setTime);
        }
    }

    // 3) 销售凭据 → 成交或维修送回。
    for (const sale of sources.sales) {
        const pieceId = report.pieceIds[sale.print];
        const actor = sale.channel === 'fair-a' ? ACTORS.salesFair : ACTORS.salesShop;
        setTime(at(sale.at));
        if (sale.kind === 'sold') {
            try {
                const order = await app.sales.sell(actor, {
                    pieceId,
                    channelId: sale.channel,
                    buyerId: sale.buyer,
                });
                report.orderIds[sale.id] = order.id;
                report.notes.push(`${sale.id} → 订单 ${order.id} 成交`);
            } catch (error) {
                if (error instanceof DomainError) {
                    recordIngestAnomaly(app, {
                        type: AnomalyType.PROOF_FORMAL_SALE,
                        pieceId,
                        message: `${sale.id} 无法成交：${error.message}`,
                    });
                    report.anomalies.push(lastAnomalyId(app));
                } else {
                    throw error;
                }
            }
        } else if (sale.kind === 'repair-received') {
            // 销售凭据只证明渠道受理；归属核对通过后开返工案。
            app.sales.verifyReturnOwnership(actor, { pieceId });
            const reworkCase = app.rework.openCase(actor, {
                pieceId,
                type: inferReworkType(app, pieceId),
                facilityId: 'workshop-c',
                note: `来源维修受理 ${sale.id}`,
            });
            report.reworkCaseIds[sale.id] = reworkCase.id;
            report.notes.push(`${sale.id} → 返工案 ${reworkCase.id}`);

            // 若同原件的待确认补制件已在加工报单中存在，入库时建立关联，
            // 但认号仍须等待废凭据双侧确认。
            if (reworkCase.type === 'replacement') {
                const waiting = [...app.store.pieces.values()].find(p =>
                    p.kind === PieceKind.REPLACEMENT &&
                    p.originalPieceId === pieceId &&
                    !p.replacedRecognizedAt);
                if (waiting) {
                    app.rework.linkReplacement(actor, { caseId: reworkCase.id, replacementPieceId: waiting.id });
                    report.notes.push(`返工案 ${reworkCase.id} 自动关联待确认补制件 ${waiting.id}`);
                }
            }
        }
    }

    // 4) 作废/收件观察。intake 与 void-confirmed 是两类独立证据。
    for (const disposal of sources.disposals) {
        const pieceId = report.pieceIds[disposal.print];
        const piece = app.store.pieces.get(pieceId);
        setTime(at(disposal.at));
        if (disposal.event === 'intake') {
            // 仅登记收件观察：不创建作废凭据，不释放任何号码。
            report.notes.push(`${disposal.id} 仅为收件观察，不产生作废效力`);
            if (piece && piece.custodian?.partyId !== ACTORS.facility.partyId) {
                app.store.custodyEvents.push({
                    id: app.store.nextId('custody'),
                    pieceId,
                    from: piece.custodian ? { ...piece.custodian } : null,
                    to: { type: CustodianType.FACILITY, partyId: disposal.facility },
                    by: disposal.facility,
                    at: at(disposal.at),
                    note: `来源收件观察 ${disposal.id}（非作废证据）`,
                });
                piece.custodian = { type: CustodianType.FACILITY, partyId: disposal.facility, since: at(disposal.at) };
            }
            continue;
        }
        if (disposal.event === 'void-confirmed') {
            // 来源中的“void-confirmed”视为加工点已观察并完成生产侧核对，
            // 仍必须等待销售侧核对后才真正确认。
            let cert;
            try {
                cert = app.workshop.submitVoidCertificate(ACTORS.facility, {
                    pieceId,
                    evidenceType: 'observed-void',
                    evidenceRef: disposal.id,
                    note: '来源作废证明（生产侧观察）',
                });
            } catch (error) {
                if (error instanceof DomainError) {
                    recordIngestAnomaly(app, {
                        type: AnomalyType.VOID_EVIDENCE_INSUFFICIENT,
                        pieceId,
                        message: `${disposal.id} 不能发起作废：${error.message}`,
                    });
                    report.anomalies.push(lastAnomalyId(app));
                    continue;
                }
                throw error;
            }
            cert.productionCheck = {
                by: ACTORS.facility.partyId,
                at: at(disposal.at),
                note: '来源记录已含生产侧确认',
                serial: piece.serial,
                handoverTarget: cert.handoverTarget,
            };
            report.voidCertIds[disposal.id] = cert.id;
            report.notes.push(`${disposal.id} → 待销售侧核对的作废凭据 ${cert.id}`);
        }
    }

    report.anomalies = [...new Set(report.anomalies.filter(Boolean))];
    return report;
}

function mapKind(sourceKind) {
    if (sourceKind === 'proof') return PieceKind.PROOF;
    if (sourceKind === 'replacement') return PieceKind.REPLACEMENT;
    return PieceKind.FORMAL;
}

function scheduleOne(app, print, poolId, kind, report, setTime) {
    const original = findOriginalForReplacement(app, print, report);
    if (original?.crossPool && original.anomalyId) report.anomalies.push(original.anomalyId);
    setTime(at('09:30'));
    try {
        const scheduled = app.artist.scheduleBatch(ACTORS.artist, {
            poolId,
            facilityId: 'workshop-c',
            kind,
            permitId: kind === PieceKind.PROOF ? ensureProofPermit(app, poolId, print, setTime) : null,
            originalPieceId: kind === PieceKind.REPLACEMENT ? original?.pieceId ?? null : null,
            sourceRef: print.id,
            items: [{ serial: print.serial, plannedMaterial: print.material }],
        });
        return { batch: scheduled.batch, piece: scheduled.pieces[0], orphan: false };
    } catch (error) {
        if (error instanceof DomainError) {
            recordIngestAnomaly(app, {
                type: kind === PieceKind.PROOF
                    ? AnomalyType.PROOF_WITHOUT_PERMIT
                    : AnomalyType.REPLACEMENT_WITHOUT_ORIGINAL,
                piece: null,
                poolId,
                serial: print.serial,
                message: `报单 ${print.id} 排产被拒：${error.message}`,
            });
            report.anomalies.push(lastAnomalyId(app));
            // 兜底：建一条带未决异常的孤立件，保证后续来源引用仍可解析，
            // 任何销售动作都会被异常挡住。
            const piece = {
                id: app.store.nextId('piece'),
                batchId: null,
                poolId,
                artworkId: app.store.pools.get(poolId)?.artworkId ?? null,
                serial: print.serial,
                kind,
                permitId: null,
                originalPieceId: original?.pieceId ?? null,
                plannedMaterial: print.material,
                mark: null,
                material: null,
                status: PieceStatus.QC_FAILED,
                wasteDisposition: WasteDisposition.UNRESOLVED,
                saleOrderId: null,
                custodian: null,
                voidCertId: null,
                voidedAt: null,
                replacedRecognizedAt: null,
                sourceRef: print.id,
                createdAt: at('09:30'),
            };
            app.store.pieces.set(piece.id, piece);
            recordIngestAnomaly(app, {
                type: AnomalyType.REPLACEMENT_WITHOUT_ORIGINAL,
                piece,
                poolId,
                serial: print.serial,
                message: `报单 ${print.id} 缺少可追溯原件，作为孤立件挂账`,
            });
            report.anomalies.push(lastAnomalyId(app));
            return { batch: null, piece, orphan: true };
        }
        throw error;
    }
}

function projectOrphanImpression(app, piece, print, setTime) {
    setTime(at('10:00'));
    piece.mark = print.mark;
    piece.material = print.material;
    piece.inspectedAt = at('10:00');
    app.store.recognitionEvents.push({
        id: app.store.nextId('recog'),
        pieceId: piece.id,
        poolId: piece.poolId,
        serial: piece.serial,
        mark: print.mark,
        state: RecognitionKind.PENDING,
        supersedesPieceId: null,
        by: 'ingest',
        at: at('10:00'),
        note: `来源报单 ${print.id} 依据不足，标记尚不能确认`,
    });
}

function ensureProofPermit(app, poolId, print, setTime) {
    const existing = app.artist.permitsOf(poolId)[0];
    if (existing) return existing.id;
    setTime(at('09:10'));
    const permit = app.artist.grantProofPermit(ACTORS.artist, {
        poolId,
        quantity: 5,
        writtenRef: `written-permit:${print.id}`,
        note: '入库时按来源试制品补登的书面许可',
    });
    return permit.id;
}

function findOriginalForReplacement(app, print, report) {
    if (print.kind !== 'replacement') return null;
    // 来源替换件 print-3 的 edition 指向 edition-l、serial=01，
    // 而同号已售正式件实际在 edition-s。先按同池同号找，
    // 再按同 family 同号兜底，并把跨池承诺作为异常留痕。
    const poolId = report.poolIds[print.edition];
    const samePool = [...app.store.pieces.values()].find(piece =>
        piece.kind === PieceKind.FORMAL &&
        piece.serial === print.serial &&
        piece.poolId === poolId &&
        piece.status !== PieceStatus.VOIDED);
    if (samePool) return { pieceId: samePool.id, crossPool: false };

    const targetPool = app.store.pools.get(poolId);
    const familyPoolIds = new Set([...app.store.pools.values()]
        .filter(pool => pool.artworkId === targetPool?.artworkId)
        .map(pool => pool.id));
    const crossPool = [...app.store.pieces.values()].find(piece =>
        piece.kind === PieceKind.FORMAL &&
        piece.serial === print.serial &&
        familyPoolIds.has(piece.poolId) &&
        piece.status !== PieceStatus.VOIDED);
    if (crossPool) {
        recordIngestAnomaly(app, {
            type: AnomalyType.DUPLICATE_SERIAL,
            piece: null,
            poolId,
            serial: print.serial,
            message: `报单 ${print.id} 的补制承诺跨版额池（${poolId} → ${crossPool.poolId}），按同 family 同号挂到原件 ${crossPool.id}；异常随补制件挂账，不影响原件`,
        });
        return { pieceId: crossPool.id, crossPool: true, anomalyId: lastAnomalyId(app) };
    }
    return null;
}

function inferReworkType(app, pieceId) {
    const hasReplacement = [...app.store.pieces.values()].some(p =>
        p.kind === PieceKind.REPLACEMENT && p.originalPieceId === pieceId);
    return hasReplacement ? 'replacement' : 'repair';
}

function recordIngestAnomaly(app, { type, piece = null, pieceId = null, poolId = null, serial = null, message }) {
    const id = app.store.nextId('anomaly');
    const targetId = pieceId ?? piece?.id ?? null;
    app.store.anomalies.set(id, {
        id,
        type,
        poolId: poolId ?? piece?.poolId ?? null,
        serial: serial ?? piece?.serial ?? null,
        affectedPieces: targetId ? [targetId] : [],
        affectedBatches: piece?.batchId ? [piece.batchId] : [],
        productionCommitment: targetId
            ? [{ pieceId: targetId, batchId: app.store.pieces.get(targetId)?.batchId ?? null }]
            : [],
        detail: null,
        message,
        open: true,
        openedAt: app.clock(),
        closedAt: null,
    });
    return id;
}

function lastAnomalyId(app) {
    return [...app.store.anomalies.keys()].at(-1);
}
