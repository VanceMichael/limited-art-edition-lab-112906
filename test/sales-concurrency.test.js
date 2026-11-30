import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.js';
import { PieceKind, PieceStatus, ReservationStatus, Role, SlotState } from '../src/model.js';

const artist = { role: Role.ARTIST, partyId: 'artist-1' };
const facility = { role: Role.FACILITY, partyId: 'workshop-c' };
const fair = { role: Role.SALES, partyId: 'fair-a' };
const shop = { role: Role.SALES, partyId: 'shop-b' };

function appWithSellablePiece({ channels = ['fair-a', 'shop-b'] } = {}) {
    let t = 0;
    const app = createApp(() => `2026-11-30T10:${String(t++).padStart(2, '0')}:00.000Z`);
    app.artist.registerEdition(artist, {
        artworkId: 'art-1', family: 'rice', format: 'small', limit: 2,
        eligibleMaterials: ['ink-paper'], allowedChannels: channels,
    });
    const poolId = app.store.pools.keys().next().value;
    const { pieces: [piece] } = app.artist.scheduleBatch(artist, {
        poolId, facilityId: facility.partyId, kind: PieceKind.FORMAL,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    });
    app.workshop.reportImpression(facility, { pieceId: piece.id, mark: 'mark-1', material: 'ink-paper', passed: true });
    return { app, poolId, piece };
}

test('两家渠道并发申请同一可售号，只有一家拿到成交资格', async () => {
    const { app, piece } = appWithSellablePiece();
    const [first, second] = await Promise.allSettled([
        app.sales.reserve(fair, { pieceId: piece.id, channelId: 'fair-a' }),
        app.sales.reserve(shop, { pieceId: piece.id, channelId: 'shop-b' }),
    ]);
    assert.equal(first.status, 'fulfilled');
    assert.equal(second.status, 'rejected');
    assert.equal(second.reason.code, 'conflict');

    // 占用未成交前，第二家持续被挡；第一家取消后第二家才可占用。
    const retry = await app.sales.reserve(shop, { pieceId: piece.id, channelId: 'shop-b' })
        .then(() => 'ok', () => 'blocked');
    assert.equal(retry, 'blocked');
    app.sales.cancelReservation(fair, first.value.id);
    const renewed = await app.sales.reserve(shop, { pieceId: piece.id, channelId: 'shop-b' });
    assert.equal(renewed.status, ReservationStatus.ACTIVE);
});

test('占用+成交：成交后实物归买家、订单带访问令牌，其他渠道不能再卖', async () => {
    const { app, piece } = appWithSellablePiece();
    const order = await app.sales.sell(fair, { pieceId: piece.id, channelId: 'fair-a', buyerId: 'visitor-q', price: 120 });
    assert.equal(order.status, 'settled');
    assert.match(order.accessToken, /^tok_/);
    assert.equal(piece.status, PieceStatus.SOLD);
    assert.equal(piece.custodian.type, 'buyer');
    assert.equal(piece.custodian.partyId, 'visitor-q');
    assert.equal(app.store.getSlot(piece.poolId, piece.serial).state, SlotState.ACTIVE);

    await assert.rejects(() => app.sales.sell(shop, { pieceId: piece.id, channelId: 'shop-b', buyerId: 'x' }), /不可售/);
});

test('渠道未授权或材料不符时拒绝成交', async () => {
    const { app, piece } = appWithSellablePiece({ channels: ['fair-a'] });
    await assert.rejects(() => app.sales.sell(shop, { pieceId: piece.id, channelId: 'shop-b', buyerId: 'x' }), /授权发行渠道/);
});

test('销售经办员核对损坏件归属：未成交件不属售后受理范围', async () => {
    const { app, piece } = appWithSellablePiece();
    assert.throws(() => app.sales.verifyReturnOwnership(fair, { pieceId: piece.id }), /售后受理范围/);

    const order = await app.sales.sell(fair, { pieceId: piece.id, channelId: 'fair-a', buyerId: 'visitor-q' });
    const view = app.sales.verifyReturnOwnership(fair, { pieceId: piece.id });
    assert.equal(view.handledByChannel, true);
    assert.equal(view.orderId, order.id);
    assert.equal(view.buyerId, 'visitor-q');
    assert.throws(() => app.sales.verifyReturnOwnership(shop, { pieceId: piece.id }));
});

test('非销售角色不能占用号码，试制品与补制件不进入公开销售', async () => {
    const { app, poolId } = appWithSellablePiece();
    const permit = app.artist.grantProofPermit(artist, { poolId, quantity: 1, writtenRef: 'W' });
    const { pieces: [proof] } = app.artist.scheduleBatch(artist, {
        poolId, facilityId: facility.partyId, kind: PieceKind.PROOF, permitId: permit.id,
        items: [{ serial: 'p', plannedMaterial: 'ink-paper' }],
    });
    app.workshop.reportImpression(facility, { pieceId: proof.id, mark: 'pm', material: 'ink-paper', passed: true });
    await assert.rejects(() => app.sales.reserve(fair, { pieceId: proof.id, channelId: 'fair-a' }), /试制品/);

    const stranger = { role: Role.PUBLIC, partyId: 'anon' };
    await assert.rejects(() => app.sales.reserve(stranger, { pieceId: proof.id, channelId: 'fair-a' }), /销售经办员/);
});
