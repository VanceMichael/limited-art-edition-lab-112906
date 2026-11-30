import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createApp } from '../src/app.js';
import { createBusinessHandler } from '../src/http.js';
import { PieceKind, Role } from '../src/model.js';

const artist = { role: Role.ARTIST, partyId: 'artist-1' };
const facility = { role: Role.FACILITY, partyId: 'workshop-c' };
const fair = { role: Role.SALES, partyId: 'fair-a' };
const shop = { role: Role.SALES, partyId: 'shop-b' };

async function harness() {
    const app = createApp();
    const server = createServer(createBusinessHandler(app));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, body, actor) => {
        const headers = { 'Content-Type': 'application/json' };
        if (actor) {
            headers['x-actor-role'] = actor.role;
            headers['x-actor-party'] = actor.partyId;
        }
        const response = await fetch(base + path, {
            method,
            headers,
            body: body ? JSON.stringify(body) : undefined,
        });
        return { status: response.status, json: await response.json() };
    };
    return { app, server, call, base };
}

test('HTTP 全链路：授权→生产→质检→并发抢号→成交→公开查验', async t => {
    const { app, server, call } = await harness();
    t.after(() => new Promise(resolve => server.close(resolve)));

    const reg = await call('POST', '/api/artist/editions', {
        artworkId: 'art-1', family: 'rice', format: 'small', limit: 2,
        eligibleMaterials: ['ink-paper'], allowedChannels: ['fair-a', 'shop-b'],
    }, artist);
    assert.equal(reg.status, 200);
    const poolId = reg.json.poolId;

    const batch = await call('POST', '/api/artist/batches', {
        poolId, facilityId: 'workshop-c', kind: PieceKind.FORMAL,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    }, artist);
    assert.equal(batch.status, 200);
    const pieceId = batch.json.pieces[0].id;

    const report = await call('POST', '/api/facility/impressions', {
        pieceId, mark: 'mark-http-1', material: 'ink-paper', passed: true,
    }, facility);
    assert.equal(report.status, 200);

    // 无角色头禁止访问受保护接口。
    const denied = await call('GET', `/api/artist/pools/${poolId}/availability`, null, null);
    assert.equal(denied.status, 403);

    // 并发抢号：只有一家成功。
    const [r1, r2] = await Promise.all([
        call('POST', '/api/sales/reservations', { pieceId, channelId: 'fair-a' }, fair),
        call('POST', '/api/sales/reservations', { pieceId, channelId: 'shop-b' }, shop),
    ]);
    const statuses = [r1.status, r2.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const winner = r1.status === 200 ? r1 : r2;
    const winnerActor = r1.status === 200 ? fair : shop;
    const order = await call('POST', '/api/sales/checkout', {
        reservationId: winner.json.id, buyerId: 'buyer-http', price: 88,
    }, winnerActor);
    assert.equal(order.status, 200);

    const pub = await call('GET', '/api/public/marks/mark-http-1');
    assert.equal(pub.status, 200);
    assert.equal(pub.json.publicStatus, 'valid');
    assert.equal(JSON.stringify(pub.json).includes('buyer-http'), false);
});

test('HTTP 角色边界与错误码：试制品成交被拒，快递单不能作废', async t => {
    const { server, call } = await harness();
    t.after(() => new Promise(resolve => server.close(resolve)));

    const reg = await call('POST', '/api/artist/editions', {
        artworkId: 'art-2', family: 'street', format: 'proof', limit: 0,
        eligibleMaterials: ['linen'], allowedChannels: ['show-only'],
    }, artist);
    const poolId = reg.json.poolId;
    const permit = await call('POST', '/api/artist/proof-permits', {
        poolId, quantity: 1, writtenRef: 'WR-http',
    }, artist);
    const batch = await call('POST', '/api/artist/batches', {
        poolId, facilityId: 'workshop-c', kind: PieceKind.PROOF, permitId: permit.json.id,
        items: [{ serial: 'p1', plannedMaterial: 'linen' }],
    }, artist);
    const pieceId = batch.json.pieces[0].id;
    await call('POST', '/api/facility/impressions', {
        pieceId, mark: 'mark-proof-http', material: 'linen', passed: true,
    }, facility);

    const blocked = await call('POST', '/api/sales/sell', {
        pieceId, channelId: 'show-only', buyerId: 'b',
    }, { role: Role.SALES, partyId: 'show-only' });
    assert.equal(blocked.status, 403, '试制品不得作为正式件成交');

    const courier = await call('POST', '/api/facility/void-certificates', {
        pieceId, evidenceType: 'courier-receipt', evidenceRef: 'C1',
    }, facility);
    assert.equal(courier.status, 422, '维修快递单不能作为作废凭据');
});

test('HTTP 买家订单接口用订单令牌，公开接口无身份头也可访问', async t => {
    const { server, call } = await harness();
    t.after(() => new Promise(resolve => server.close(resolve)));

    const reg = await call('POST', '/api/artist/editions', {
        artworkId: 'art-3', family: 'fam', format: 's', limit: 1,
        eligibleMaterials: ['ink-paper'], allowedChannels: ['fair-a'],
    }, artist);
    const batch = await call('POST', '/api/artist/batches', {
        poolId: reg.json.poolId, facilityId: 'workshop-c', kind: PieceKind.FORMAL,
        items: [{ serial: '1', plannedMaterial: 'ink-paper' }],
    }, artist);
    const pieceId = batch.json.pieces[0].id;
    await call('POST', '/api/facility/impressions', { pieceId, mark: 'mark-c', material: 'ink-paper', passed: true }, facility);
    const order = await call('POST', '/api/sales/sell', { pieceId, channelId: 'fair-a', buyerId: 'buyer-c' }, fair);
    assert.equal(order.status, 200);

    const noToken = await fetch(`http://${'127.0.0.1'}:${server.address().port}/api/customer/orders/${order.json.id}`);
    assert.equal(noToken.status, 403);

    const ok = await fetch(`http://127.0.0.1:${server.address().port}/api/customer/orders/${order.json.id}`, {
        headers: { 'x-order-token': order.json.accessToken },
    });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.orderId, order.json.id);
});
