import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAppFromSources } from '../src/ingest.js';
import { AnomalyType, PieceKind, PieceStatus, PublicStatus, Role, VoidCertStatus } from '../src/model.js';

test('来源记录入库：授权、报单、成交、收件观察与作废证明各自归位', async () => {
    const { app, report } = await buildAppFromSources();
    const { store } = app;

    // 三个授权池，试制品池 limit=0 不生成正式版号槽。
    assert.equal(store.pools.size, 3);
    const proofPool = report.poolIds['sample-x'];
    assert.equal(store.allSlotsOf(proofPool).length, 0);

    // 两件正式件成交，买家与订单建立。
    const print1 = store.pieces.get(report.pieceIds['print-1']);
    const print2 = store.pieces.get(report.pieceIds['print-2']);
    assert.equal(print1.status, PieceStatus.IN_REWORK);
    assert.equal(print2.status, PieceStatus.SOLD);
    assert.equal(store.orders.get(print2.saleOrderId).buyerId, 'visitor-z');

    // 试制品入库但不可正式成交。
    const proof = store.pieces.get(report.pieceIds['print-x']);
    assert.equal(proof.kind, PieceKind.PROOF);
    assert.equal(proof.status, PieceStatus.IN_STOCK);

    // 跨池补制件作为待确认重制挂到 print-1，异常只挂补制件，原件可售性不受影响。
    const replacement = store.pieces.get(report.pieceIds['print-3']);
    assert.equal(replacement.kind, PieceKind.REPLACEMENT);
    assert.equal(replacement.originalPieceId, print1.id);
    assert.equal(replacement.replacedRecognizedAt, null);
    const anomaly = store.anomalies.get(report.anomalies[0]);
    assert.equal(anomaly.type, AnomalyType.DUPLICATE_SERIAL);
    assert.deepEqual(anomaly.affectedPieces, []);
});

test('入库后作废凭据仅生产侧核对，销售侧未确认前号码不释放', async () => {
    const { app, report } = await buildAppFromSources();
    const certId = report.voidCertIds['ret-2'];
    const cert = app.store.voidCerts.get(certId);
    assert.equal(cert.status, VoidCertStatus.PENDING);
    assert.ok(cert.productionCheck);
    assert.equal(cert.salesCheck, null);

    const original = app.store.pieces.get(report.pieceIds['print-1']);
    assert.notEqual(original.status, PieceStatus.VOIDED, '收件观察+单侧核对不能作废原件');
    const slot = app.store.getSlot(original.poolId, original.serial);
    assert.equal(slot.recognizedPieceId, original.id);

    // 销售侧核对后才确认并释放为待补制状态。
    app.workshop.confirmVoidCertificate({ role: Role.SALES, partyId: 'fair-a' }, { certId });
    assert.equal(cert.status, VoidCertStatus.CONFIRMED);
    assert.equal(original.status, PieceStatus.VOIDED);
    assert.equal(slot.state, 'pending-replacement');
});

test('入库后的公开查验：三态可辨、替换链可查、买家身份永不外泄', async () => {
    const { app, report } = await buildAppFromSources();
    const print1 = app.store.pieces.get(report.pieceIds['print-1']);
    const print3 = app.store.pieces.get(report.pieceIds['print-3']);

    const markView = app.public.verifyMark('mark-a93');
    assert.equal(markView.publicStatus, PublicStatus.VALID);
    assert.equal(JSON.stringify(markView).includes('visitor-q'), false);

    const replView = app.public.verifyMark('mark-a95');
    assert.equal(replView.publicStatus, PublicStatus.UNCONFIRMED, '补制件认号前尚不能确认');

    const serialView = app.public.verifySerial(print1.poolId, print1.serial);
    // 跨池补制件通过替换关系仍可从旧编号追到，但买家身份不出现。
    assert.equal(serialView.entries.some(e => e.pieceId === print3.id), true);
    assert.equal(serialView.replacementChain.some(c => c.replacesPieceId === print1.id), true);
    assert.equal(JSON.stringify(serialView).includes('visitor'), false);

    // 试制品可查但状态明确，且不暴露买家。
    const proofView = app.public.verifyMark('mark-x31');
    assert.equal(proofView.kind, PieceKind.PROOF);
});

test('入库后买家凭订单令牌查看返工进度，且看不到他人订单', async () => {
    const { app, report } = await buildAppFromSources();
    const orderId = report.orderIds['sale-1'];
    const token = app.store.orders.get(orderId).accessToken;
    const view = app.rework.customerView({ orderId, accessToken: token });
    assert.equal(view.activeRework.type, 'replacement');
    assert.equal(view.canRecoverOriginal, true, '作废凭据未双侧确认前，买家仍可期待收回原件');
    assert.equal(view.originalPiece.custodian.partyId, 'workshop-c');

    assert.throws(() => app.rework.customerView({ orderId, accessToken: 'nope' }), /令牌/);
});

test('入库卷宗按发行批、实物标记、返工凭据三区分开', async () => {
    const { app } = await buildAppFromSources();
    const dossier = app.artist.dossierFor({ role: Role.ARTIST, partyId: 'artist-origin' }, 'art:rice-home');
    assert.ok(dossier.issuanceBatches.length > 0);
    assert.ok(dossier.physicalMarks.length > 0);
    const sectionKeys = new Set(dossier.physicalMarks.map(e => e.state));
    assert.ok(sectionKeys.has('recognized') || sectionKeys.has('recognition-pending'));
    assert.ok(Array.isArray(dossier.reworkEvidence));
});
