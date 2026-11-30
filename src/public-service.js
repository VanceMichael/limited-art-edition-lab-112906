/**
 * 公开查验服务。
 *
 * 任何人可凭物理标记或编号查验，但返回内容：
 * - 只区分仍有效 / 已被替代 / 尚不能确认；
 * - 旧版编号仍能查到替换关系链；
 * - 永远不返回买家身份（custodian 中的 buyer 一律脱敏为类型）。
 */
import { invalid, notFound } from './errors.js';
import { normalizeSerial } from './store.js';
import {
    PieceKind,
    PieceStatus,
    PublicStatus,
    RecognitionKind,
} from './model.js';

export class PublicService {
    #store;

    constructor(store) {
        this.#store = store;
    }

    /** 凭物理标记查验。 */
    verifyMark(mark) {
        if (!mark) throw invalid('必须提供物理标记 mark');
        const piece = this.#store.findPieceByMark(mark);
        if (!piece) throw notFound(`查无物理标记 ${mark}`);
        return this.#buildView(piece);
    }

    /** 凭版额池+编号查验：同号可能有原件与补制件，全部列出并给出替换链。 */
    verifySerial(poolId, serial) {
        if (!poolId || !serial) throw invalid('必须提供 poolId 与 serial');
        const key = normalizeSerial(serial);
        const inPool = [...this.#store.pieces.values()]
            .filter(p => p.poolId === poolId && normalizeSerial(p.serial) === key);
        // 跨池补制（来源错位）也要能从旧编号追到：纳入指向本池件的补制件，
        // 以及本池补制件指向的原件。
        const linked = [];
        for (const piece of inPool) {
            if (piece.originalPieceId) {
                const original = this.#store.pieces.get(piece.originalPieceId);
                if (original && !inPool.includes(original)) linked.push(original);
            }
            const replacements = [...this.#store.pieces.values()].filter(p =>
                p.originalPieceId === piece.id && !inPool.includes(p));
            linked.push(...replacements);
        }
        const pieces = [...new Set([...inPool, ...linked])]
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        if (pieces.length === 0) throw notFound(`查无版号 ${poolId}#${serial}`);
        return {
            poolId,
            serial,
            entries: pieces.map(piece => this.#buildView(piece)),
            replacementChain: this.#chainOf(pieces),
        };
    }

    #buildView(piece) {
        const recognition = this.#store.recognitionEvents
            .filter(e => e.pieceId === piece.id)
            .map(e => ({ state: e.state, at: e.at, note: e.note, supersedesPieceId: e.supersedesPieceId }));
        const publicStatus = this.#statusOf(piece);
        const view = {
            pieceId: piece.id,
            poolId: piece.poolId,
            serial: piece.serial,
            mark: piece.mark,
            material: piece.material,
            kind: piece.kind,
            publicStatus,
            statusReason: this.#reason(piece, publicStatus),
            recognition,
            // 公开可见的替换关系，但不含任何买家信息。
            replacesPieceId: piece.kind === PieceKind.REPLACEMENT ? piece.originalPieceId : null,
        };
        if (piece.status === PieceStatus.VOIDED && piece.voidCertId) {
            view.voidCertificateId = piece.voidCertId;
        }
        return view;
    }

    #chainOf(pieces) {
        const chain = [];
        for (const piece of pieces) {
            chain.push({
                pieceId: piece.id,
                kind: piece.kind,
                mark: piece.mark,
                publicStatus: this.#statusOf(piece),
                replacedRecognizedAt: piece.replacedRecognizedAt ?? null,
                voidedAt: piece.voidedAt ?? null,
                replacesPieceId: piece.originalPieceId ?? null,
            });
        }
        return chain;
    }

    #statusOf(piece) {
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

    #reason(piece, publicStatus) {
        if (publicStatus === PublicStatus.VALID) return '号牌承认有效，实物与版号对应';
        if (publicStatus === PublicStatus.SUPERSEDED) {
            return piece.kind === PieceKind.REPLACEMENT
                ? '该补制件已承认并替代旧件'
                : '原件已凭有效作废凭据被替代，旧编号仍可追溯';
        }
        if (piece.kind === PieceKind.REPLACEMENT) return '补制件已存在，但作废凭据或认号尚未完成';
        if (piece.status === PieceStatus.QC_FAILED) return '质检未通过或存在未决异常，暂不能确认';
        if (piece.wasteDisposition === 'unresolved') return '废件尚未归还或明确处置，版额仍被占用';
        if (piece.status === PieceStatus.VOIDED) return '作废流程未完整，暂不能确认';
        return '凭据不足，尚不能确认';
    }
}
