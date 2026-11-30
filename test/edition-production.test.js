import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { AnomalyType, PieceKind, PieceStatus, Role, SlotState, WasteDisposition } from '../src/model.js';

const artist = { role: Role.ARTIST, partyId: 'artist-1' };
const facility = { role: Role.FACILITY, partyId: 'workshop-c' };
const otherFacility = { role: Role.FACILITY, partyId: 'workshop-d' };
const channel = { role: Role.SALES, partyId: 'fair-a' };

function freshApp() {
    let t = 0;
    const clock = () => `2026-11-30T${String(10 + Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}:00.000Z`;
    const app = createApp(() => {
        const value = clock();
        t += 1;
        return value;
    });
    app.artist.registerEdition(artist, {
        artworkId: 'art-1', title: '稻之家', family: 'rice', format: 'small',
        limit: 3, eligibleMaterials: ['ink-paper'], allowedChannels: ['fair-a'],
    });
    app.poolId = app.store.pools.keys().next().value;
    return app;
}

test('艺术方登记授权：不同尺寸可共用一份限额，材料与渠道受限', () => {
    const app = createApp();
    app.artist.registerEdition(artist, {
        artworkId: 'art-x', family: 'fam', format: 'small', limit: 2,
        eligibleMaterials: ['ink-paper'], allowedChannels: ['fair-a'], poolPerFormat: false,
    });
    const shared = app.artist.registerEdition(artist, {
        artworkId: 'art-x', family: 'fam', format: 'large', limit: 2,
        eligibleMaterials: ['silk'], allowedChannels: ['shop-b'], poolPerFormat: false,
    });
    assert.equal(shared.limit, 2, '共用池不得抬额');
    const pool = app.store.pools.get(shared.poolId);
    assert.deepEqual(pool.formats.sort(), ['large', 'small']);
    assert.equal(pool.eligibleMaterials.includes('silk'), true);
    assert.equal(app.store.slots.size, 2, '共用限额只生成一份版号槽');

    assert.throws(() => app.artist.registerEdition(artist, {
        artworkId: 'art-y', family: 'f2', format: 's', limit: 1,
        eligibleMaterials: [], allowedChannels: ['fair-a'],
    }), /授权必须声明至少一种可发行材料/);
});

test('试制品必须凭书面许可生产，且不能按正式件成交', () => {
    const app = freshApp();
    assert.throws(() => app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.PROOF,
        items: [{ serial: 'p1', plannedMaterial: 'ink-paper' }],
    }), /书面许可/);

    const permit = app.artist.grantProofPermit(artist, {
        poolId: app.poolId, quantity: 1, writtenRef: 'WR-1',
    });
    const { pieces: [proof] } = app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.PROOF, permitId: permit.id,
        items: [{ serial: 'proof-1', plannedMaterial: 'ink-paper' }],
    });
    app.workshop.reportImpression(facility, {
        pieceId: proof.id, mark: 'mark-proof', material: 'ink-paper', passed: true,
    });
    assert.equal(proof.status, PieceStatus.IN_STOCK);
    assert.equal(app.store.getSlot(app.poolId, '1').state, SlotState.AVAILABLE, '试制品不占正式版号');

    assert.rejects(() => app.sales.sell(channel, {
        pieceId: proof.id, channelId: 'fair-a', buyerId: 'b1',
    }), /宣传试制品不能凭订单改成限量正式件/);
});

test('逐件回报：质检通过才认号并可售，物理标记全局唯一', () => {
    const app = freshApp();
    const { pieces: [p1] } = app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    });
    const result = app.workshop.reportImpression(facility, {
        pieceId: p1.id, mark: 'mark-1', material: 'ink-paper', passed: true,
    });
    assert.equal(result.anomalies.length, 0);
    assert.equal(p1.status, PieceStatus.IN_STOCK);
    assert.equal(app.store.getSlot(app.poolId, '1').state, SlotState.ACTIVE);
    assert.equal(app.store.getSlot(app.poolId, '1').recognizedPieceId, p1.id);

    // 非承接加工点无权回报。
    const { pieces: [p2] } = app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '2', plannedMaterial: 'ink-paper' }],
    });
    assert.throws(() => app.workshop.reportImpression(otherFacility, {
        pieceId: p2.id, mark: 'mark-2', material: 'ink-paper', passed: true,
    }), /承接该批的加工点/);
});

test('检测重号、材料不符与物理标记冲突，并指出受影响作品和生产承诺', async () => {
    const app = freshApp();
    const { pieces: [a] } = app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    });
    app.workshop.reportImpression(facility, { pieceId: a.id, mark: 'mark-a', material: 'ink-paper', passed: true });

    // 材料不符。
    const { pieces: [b] } = app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '2', plannedMaterial: 'ink-paper' }],
    });
    const bad = app.workshop.reportImpression(facility, { pieceId: b.id, mark: 'mark-b', material: 'linen', passed: true });
    assert.equal(bad.anomalies[0].type, AnomalyType.MATERIAL_MISMATCH);
    assert.deepEqual(bad.anomalies[0].affectedPieces, [b.id]);
    assert.equal(bad.anomalies[0].productionCommitment[0].batchId, b.batchId);
    assert.equal(b.status, PieceStatus.QC_FAILED);

    // 物理标记冲突。
    const { pieces: [c] } = app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '3', plannedMaterial: 'ink-paper' }],
    });
    const dup = app.workshop.reportImpression(facility, { pieceId: c.id, mark: 'mark-a', material: 'ink-paper', passed: true });
    assert.equal(dup.anomalies.some(x => x.type === AnomalyType.DUPLICATE_MARK), true);
    assert.deepEqual(dup.anomalies.find(x => x.type === AnomalyType.DUPLICATE_MARK).affectedPieces, [c.id]);
    assert.equal(
        dup.anomalies.find(x => x.type === AnomalyType.DUPLICATE_MARK).detail.referencePieceId,
        a.id,
        '冲突异常仍指出受影响的原作品',
    );
    assert.equal(c.status, PieceStatus.QC_FAILED);

    // 其他编号依据完整，仍可正常卖出；质检废件本身被挡在销售之外。
    await assert.rejects(async () => {
        await app.sales.sell(channel, { pieceId: b.id, channelId: 'fair-a', buyerId: 'buyer' });
    }, /不可售|未决异常/);
    // 正常件不受牵连。
    const order = await app.sales.sell(channel, { pieceId: a.id, channelId: 'fair-a', buyerId: 'buyer-ok' });
    assert.equal(order.status, 'settled');
});

test('未处置废件持续占版额；归还或凭证据销毁后才释放', () => {
    const app = freshApp();
    const { pieces: [p] } = app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    });
    app.workshop.reportImpression(facility, { pieceId: p.id, mark: 'm', material: 'ink-paper', passed: false });
    assert.equal(p.wasteDisposition, WasteDisposition.UNRESOLVED);
    const blocked = app.artist.availabilityFor(artist, app.poolId).find(s => s.serial === '1');
    assert.equal(blocked.trulyAvailable, false);
    assert.equal(blocked.unresolvedWaste, true);

    assert.throws(() => app.workshop.disposeWaste(facility, {
        pieceId: p.id, disposition: WasteDisposition.DESTROYED,
    }), /销毁废件必须附处置证据/);

    app.workshop.disposeWaste(facility, { pieceId: p.id, disposition: WasteDisposition.DESTROYED, evidenceRef: 'EV-1' });
    const slot = app.store.getSlot(app.poolId, '1');
    assert.equal(slot.state, SlotState.AVAILABLE, '明确销毁后版号释放');
    assert.equal(p.status, PieceStatus.VOIDED);
});

test('正式版号不能重复排产，重号排产被阻断并留异常', () => {
    const app = freshApp();
    app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    });
    assert.throws(() => app.artist.scheduleBatch(artist, {
        poolId: app.poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '01', plannedMaterial: 'ink-paper' }], // 归一化后同号
    }), /不可再排产/);
    assert.equal(app.artist.listAnomalies(artist).some(a => a.type === AnomalyType.DUPLICATE_SERIAL), true);
});
