import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import {
    CustodianType, OrderStatus, PieceKind, PieceStatus, PublicStatus,
    ReworkType, Role, SlotState, VoidCertStatus,
} from '../src/model.js';

const artist = { role: Role.ARTIST, partyId: 'artist-1' };
const facility = { role: Role.FACILITY, partyId: 'workshop-c' };
const channel = { role: Role.SALES, partyId: 'fair-a' };
const buyerId = 'visitor-q';

function soldApp() {
    let t = 0;
    const app = createApp(() => `2026-11-30T11:${String(t++).padStart(2, '0')}:00.000Z`);
    app.artist.registerEdition(artist, {
        artworkId: 'art-1', family: 'rice', format: 'small', limit: 3,
        eligibleMaterials: ['ink-paper'], allowedChannels: ['fair-a'],
    });
    const poolId = app.store.pools.keys().next().value;
    const { pieces: [original] } = app.artist.scheduleBatch(artist, {
        poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    });
    app.workshop.reportImpression(facility, { pieceId: original.id, mark: 'mark-orig', material: 'ink-paper', passed: true });
    return { app, poolId, original };
}

async function sellOriginal(app, original) {
    return app.sales.sell(channel, { pieceId: original.id, channelId: 'fair-a', buyerId, price: 100 });
}

test('修复原件：编号与销售权利不变，归还同一买家且不新增认号事件', async () => {
    const { app, original } = soldApp();
    const order = await sellOriginal(app, original);
    const recogBefore = app.workshop.recognitionTrail(original.id).length;

    const reworkCase = app.rework.openCase(channel, {
        pieceId: original.id, type: ReworkType.REPAIR, facilityId: facility.partyId,
    });
    assert.equal(original.status, PieceStatus.IN_REWORK);
    app.rework.completeRepair(facility, { caseId: reworkCase.id });

    assert.equal(original.status, PieceStatus.SOLD);
    assert.equal(original.saleOrderId, order.id);
    assert.equal(original.custodian.partyId, buyerId);
    assert.equal(app.workshop.recognitionTrail(original.id).length, recogBefore, '修复不产生新认号事件');
    assert.equal(app.store.getSlot(original.poolId, original.serial).recognizedPieceId, original.id);
});

test('维修快递单不能释放号码；作废凭据须生产与销售两侧核对', async () => {
    const { app, original } = soldApp();
    await sellOriginal(app, original);
    app.rework.openCase(channel, { pieceId: original.id, type: ReworkType.REPLACEMENT, facilityId: facility.partyId });

    // 仅凭“已收到”的维修/快递单提交作废，被直接拒绝。
    assert.throws(() => app.workshop.submitVoidCertificate(facility, {
        pieceId: original.id, evidenceType: 'courier-receipt', evidenceRef: 'COURIER-1',
    }), /维修\/快递单不能作为作废凭据/);

    const cert = app.workshop.submitVoidCertificate(facility, {
        pieceId: original.id, evidenceType: 'observed-void', evidenceRef: 'VOID-EV-1',
    });
    // 只有一侧核对时号码不释放。
    app.workshop.confirmVoidCertificate(facility, { certId: cert.id });
    assert.equal(cert.status, VoidCertStatus.PENDING);
    assert.equal(app.store.getSlot(original.poolId, original.serial).state, SlotState.ACTIVE);
    assert.equal(original.status, PieceStatus.IN_REWORK, '单侧核对不得终结原件');

    app.workshop.confirmVoidCertificate(channel, { certId: cert.id });
    assert.equal(cert.status, VoidCertStatus.CONFIRMED);
    assert.equal(original.status, PieceStatus.VOIDED);
    assert.equal(app.store.getSlot(original.poolId, original.serial).state, SlotState.PENDING_REPLACEMENT);
});

test('补制全流程：待确认重制可先排产，认号前不能取代公开原件证明；交付不另收款', async () => {
    const { app, poolId, original } = soldApp();
    const order = await sellOriginal(app, original);

    // 原件尚未作废即可安排待确认重制。
    const { pieces: [replacement] } = app.artist.scheduleBatch(artist, {
        poolId, facilityId: facility.partyId, kind: PieceKind.REPLACEMENT, originalPieceId: original.id,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    });
    app.workshop.reportImpression(facility, { pieceId: replacement.id, mark: 'mark-repl', material: 'ink-paper', passed: true });
    assert.equal(replacement.status, PieceStatus.IN_STOCK);
    assert.equal(app.public.verifyMark('mark-repl').publicStatus, PublicStatus.UNCONFIRMED);

    const reworkCase = app.rework.openCase(channel, { pieceId: original.id, type: ReworkType.REPLACEMENT, facilityId: facility.partyId });
    app.rework.linkReplacement(channel, { caseId: reworkCase.id, replacementPieceId: replacement.id });

    // 没有作废确认，认号与交付都被挡住。
    assert.throws(() => app.workshop.recognizeReplacement(facility, { pieceId: replacement.id }), /作废凭据/);
    assert.throws(() => app.rework.deliverReplacement(facility, { caseId: reworkCase.id }), /作废凭据/);

    const cert = app.workshop.submitVoidCertificate(facility, {
        pieceId: original.id, evidenceType: 'destruction', evidenceRef: 'EV-9',
    });
    app.workshop.confirmVoidCertificate(facility, { certId: cert.id });
    app.workshop.confirmVoidCertificate(channel, { certId: cert.id });

    // 实物转手与号牌承认是两个独立动作：先交付，认号仍未发生。
    app.rework.deliverReplacement(facility, { caseId: reworkCase.id });
    assert.equal(replacement.custodian.partyId, buyerId);
    assert.equal(replacement.replacedRecognizedAt, null, '交付不等于认号');

    // 交付后加工点不再持有实物，无权再签认号牌。
    assert.throws(() => app.workshop.recognizeReplacement(facility, { pieceId: replacement.id }), /当前持有/);

    // 公开端在认号前仍判定为“尚不能确认”。
    assert.equal(app.public.verifyMark('mark-repl').publicStatus, PublicStatus.UNCONFIRMED);
    assert.equal(app.public.verifyMark('mark-orig').publicStatus, PublicStatus.SUPERSEDED);
});

test('补制合规路径：作废确认后先认号再交付，订单迁移且不产生新成交款', async () => {
    const { app, poolId, original } = soldApp();
    const order = await sellOriginal(app, original);
    const { pieces: [replacement] } = app.artist.scheduleBatch(artist, {
        poolId, facilityId: facility.partyId, kind: PieceKind.REPLACEMENT, originalPieceId: original.id,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    });
    app.workshop.reportImpression(facility, { pieceId: replacement.id, mark: 'mark-repl-2', material: 'ink-paper', passed: true });
    const reworkCase = app.rework.openCase(channel, { pieceId: original.id, type: ReworkType.REPLACEMENT, facilityId: facility.partyId });
    app.rework.linkReplacement(channel, { caseId: reworkCase.id, replacementPieceId: replacement.id });

    const cert = app.workshop.submitVoidCertificate(facility, {
        pieceId: original.id, evidenceType: 'destruction', evidenceRef: 'EV-10',
    });
    app.workshop.confirmVoidCertificate(facility, { certId: cert.id });
    app.workshop.confirmVoidCertificate(channel, { certId: cert.id });

    // 加工点仍持件时先认号。
    app.workshop.recognizeReplacement(facility, { pieceId: replacement.id });
    assert.equal(replacement.replacedRecognizedAt !== null, true);
    assert.equal(app.store.getSlot(poolId, '1').recognizedPieceId, replacement.id);

    const ordersBefore = app.store.orders.size;
    app.rework.deliverReplacement(facility, { caseId: reworkCase.id });
    app.rework.closeReplacement(channel, { caseId: reworkCase.id });
    assert.equal(app.store.orders.size, ordersBefore, '替换交付不新增订单、不另收成交款');
    assert.equal(app.store.orders.get(order.id).status, OrderStatus.REPLACED);
    assert.equal(replacement.saleOrderId, order.id);
    assert.equal(replacement.custodian.partyId, buyerId);

    // 结案后买家视角：原件已不可收回，订单由替换件承接。
    const finalView = app.rework.customerView({ orderId: order.id, accessToken: order.accessToken });
    assert.equal(finalView.canRecoverOriginal, false);
    assert.equal(finalView.activeRework, null);
    assert.equal(finalView.finishedRework.type, ReworkType.REPLACEMENT);

    // 公开端：旧编号可查替换链，原件显示已被替代。
    const serialView = app.public.verifySerial(poolId, '1');
    assert.equal(serialView.entries.length, 2);
    const origView = serialView.entries.find(e => e.pieceId === original.id);
    const replView = serialView.entries.find(e => e.pieceId === replacement.id);
    assert.equal(origView.publicStatus, PublicStatus.SUPERSEDED);
    assert.equal(replView.publicStatus, PublicStatus.VALID);
    assert.equal(JSON.stringify(serialView).includes(buyerId), false, '公开查验不得返回买家身份');
});

test('全部退货：销售承诺终结，版号不释放，原件回渠道库存', async () => {
    const { app, original } = soldApp();
    const order = await sellOriginal(app, original);
    const reworkCase = app.rework.openCase(channel, { pieceId: original.id, type: ReworkType.FULL_RETURN, facilityId: facility.partyId });
    app.rework.completeFullReturn(channel, { caseId: reworkCase.id });

    assert.equal(order.status, OrderStatus.RETURNED);
    assert.equal(original.status, PieceStatus.IN_STOCK);
    assert.equal(original.saleOrderId, null);
    assert.equal(original.custodian.type, CustodianType.CHANNEL);
    assert.equal(app.store.getSlot(original.poolId, original.serial).state, SlotState.ACTIVE, '退货不销毁版号');
});

test('买家订单视角：原件可否收回、在谁手中、待谁确认分别可查', async () => {
    const { app, poolId, original } = soldApp();
    const order = await sellOriginal(app, original);
    const token = order.accessToken;

    // 错误令牌被拒。
    assert.throws(() => app.rework.customerView({ orderId: order.id, accessToken: 'wrong' }), /令牌/);

    const reworkCase = app.rework.openCase(channel, { pieceId: original.id, type: ReworkType.REPLACEMENT, facilityId: facility.partyId });
    let view = app.rework.customerView({ orderId: order.id, accessToken: token });
    assert.equal(view.canRecoverOriginal, true);
    assert.equal(view.activeRework.awaiting.action, 'void-certificate-confirmation');
    assert.equal(view.originalPiece.custodian.partyId, facility.partyId);

    const { pieces: [replacement] } = app.artist.scheduleBatch(artist, {
        poolId, facilityId: facility.partyId, kind: PieceKind.REPLACEMENT, originalPieceId: original.id,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    });
    app.workshop.reportImpression(facility, { pieceId: replacement.id, mark: 'mark-r3', material: 'ink-paper', passed: true });
    app.rework.linkReplacement(channel, { caseId: reworkCase.id, replacementPieceId: replacement.id });
    const cert = app.workshop.submitVoidCertificate(facility, { pieceId: original.id, evidenceType: 'destruction', evidenceRef: 'E' });
    app.workshop.confirmVoidCertificate(facility, { certId: cert.id });
    app.workshop.confirmVoidCertificate(channel, { certId: cert.id });

    view = app.rework.customerView({ orderId: order.id, accessToken: token });
    assert.equal(view.canRecoverOriginal, false);
    assert.equal(view.activeRework.awaiting.action, 'replacement-recognition');
});
