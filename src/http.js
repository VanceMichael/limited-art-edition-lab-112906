/**
 * 业务 HTTP 路由（无第三方依赖）。
 *
 * 身份通过请求头表达：
 *   x-actor-role: artist | facility | salesclerk | customer | public
 *   x-actor-party: 参与方标识（艺术方/加工点/渠道/买家）
 * 买家订单接口改用 x-order-token，公开接口无需身份头，且永不返回买家身份。
 */
import { DomainError, forbidden } from './errors.js';
import { Role } from './model.js';

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' };

export function createBusinessHandler(app) {
    const routes = buildRoutes(app);

    return async function handler(request, response) {
        const url = new URL(request.url, 'http://localhost');
        const send = (status, body) => {
            response.writeHead(status, JSON_HEADERS).end(JSON.stringify(body));
        };
        try {
            if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/api')) {
                send(200, { service: 'limited-edition-records', routes: routes.describe() });
                return;
            }
            const body = await readJsonBody(request);
            const actor = readActor(request);
            const match = routes.match(request.method, url.pathname);
            if (!match) {
                send(404, { error: 'not-found', message: `无此路由 ${request.method} ${url.pathname}` });
                return;
            }
            const result = await match.run({ body, query: url.searchParams, actor, headers: request.headers });
            const resolvedBody = result?.body && typeof result.body.then === 'function'
                ? await result.body
                : result?.body;
            send(result?.status ?? 200, resolvedBody ?? { ok: true });
        } catch (error) {
            sendError(response, error);
        }
    };
}

function buildRoutes(app) {
    const list = [];
    const add = (method, pattern, roles, run, description) => {
        const paramNames = [];
        const regex = new RegExp(`^${pattern.replace(/:([a-zA-Z]+)/g, (_, name) => {
            paramNames.push(name);
            return '([^/]+)';
        })}$`);
        list.push({
            method,
            regex,
            paramNames,
            roles,
            run: async ctx => {
                if (roles && (!ctx.actor || !roles.includes(ctx.actor.role))) {
                    throw forbidden('当前角色无权访问该接口');
                }
                const match = ctx.pathMatch;
                const params = Object.fromEntries(ctx.paramNames.map((name, i) => [name, decodeURIComponent(match[i + 1])]));
                return run({ ...ctx, params });
            },
            description,
        });
    };

    // 艺术方
    add('POST', '/api/artist/editions', [Role.ARTIST], ({ actor, body }) =>
        ({ body: app.artist.registerEdition(actor, body) }), '登记原作授权与版额池');
    add('POST', '/api/artist/proof-permits', [Role.ARTIST], ({ actor, body }) =>
        ({ body: app.artist.grantProofPermit(actor, body) }), '签发宣传试制品书面许可');
    add('POST', '/api/artist/batches', [Role.ARTIST], ({ actor, body }) =>
        ({ body: app.artist.scheduleBatch(actor, body) }), '登记印制安排（生产批）');
    add('GET', '/api/artist/pools/:poolId/availability', [Role.ARTIST], ({ actor, params }) =>
        ({ body: app.artist.availabilityFor(actor, params.poolId) }), '查哪些版额真正可用');
    add('GET', '/api/artist/artworks/:artworkId/dossier', [Role.ARTIST], ({ actor, params }) =>
        ({ body: app.artist.dossierFor(actor, params.artworkId) }), '卷宗：发行批/实物标记/返工凭据分区');
    add('GET', '/api/artist/anomalies', [Role.ARTIST, Role.FACILITY], ({ actor, query }) =>
        ({ body: app.artist.listAnomalies(actor, {
            poolId: query.get('poolId'),
            includeClosed: query.get('includeClosed') === 'true',
        }) }), '查未决异常及受影响作品/生产承诺');

    // 加工点
    add('POST', '/api/facility/impressions', [Role.FACILITY], ({ actor, body }) =>
        ({ body: app.workshop.reportImpression(actor, body) }), '逐件回报物理标记与质检');
    add('POST', '/api/facility/waste-disposals', [Role.FACILITY], ({ actor, body }) =>
        ({ body: app.workshop.disposeWaste(actor, body) }), '废件归还/销毁处置');
    add('GET', '/api/facility/unresolved-waste', [Role.FACILITY, Role.ARTIST], ({ actor, query }) =>
        ({ body: app.workshop.unresolvedWaste(actor, query.get('poolId')) }), '查仍占版额的未决废件');
    add('POST', '/api/facility/void-certificates', [Role.FACILITY, Role.SALES], ({ actor, body }) =>
        ({ body: app.workshop.submitVoidCertificate(actor, body) }), '持物负责方提交作废凭据');
    add('POST', '/api/facility/void-certificates/:certId/confirm', [Role.FACILITY, Role.SALES], ({ actor, params, body }) =>
        ({ body: app.workshop.confirmVoidCertificate(actor, { certId: params.certId, ...body }) }), '生产/销售侧分别核对作废凭据');
    add('POST', '/api/facility/void-certificates/:certId/reject', [Role.FACILITY, Role.SALES], ({ actor, params, body }) =>
        ({ body: app.workshop.rejectVoidCertificate(actor, { certId: params.certId, ...body }) }), '驳回证据不足的作废凭据');
    add('POST', '/api/facility/replacements/:pieceId/recognize', [Role.FACILITY, Role.SALES], ({ actor, params, body }) =>
        ({ body: app.workshop.recognizeReplacement(actor, { pieceId: params.pieceId, ...body }) }), '承认补制件号牌（须先有作废确认）');
    add('POST', '/api/facility/pieces/:pieceId/transfers', [Role.FACILITY, Role.SALES, Role.ARTIST], ({ actor, params, body }) =>
        ({ body: app.workshop.transferCustody(actor, { pieceId: params.pieceId, ...body }) }), '登记实物转手（与认号分开）');
    add('GET', '/api/facility/pieces/:pieceId/custody', null, ({ params }) =>
        ({ body: app.workshop.custodyTrail(params.pieceId) }), '查实物转手账本');
    add('GET', '/api/facility/pieces/:pieceId/recognition', null, ({ params }) =>
        ({ body: app.workshop.recognitionTrail(params.pieceId) }), '查号牌承认账本');

    // 销售方
    add('POST', '/api/sales/reservations', [Role.SALES], ({ actor, body }) =>
        ({ body: app.sales.reserve(actor, body) }), '占用可售号（并发安全）');
    add('POST', '/api/sales/reservations/:reservationId/cancel', [Role.SALES], ({ actor, params }) =>
        ({ body: app.sales.cancelReservation(actor, params.reservationId) }), '释放占用');
    add('POST', '/api/sales/checkout', [Role.SALES], ({ actor, body }) =>
        ({ body: app.sales.checkout(actor, body) }), '凭占用成交');
    add('POST', '/api/sales/sell', [Role.SALES], ({ actor, body }) =>
        ({ body: app.sales.sell(actor, body) }), '一步占用并成交');
    add('POST', '/api/sales/returns/verify', [Role.SALES], ({ actor, body }) =>
        ({ body: app.sales.verifyReturnOwnership(actor, body) }), '核对损坏件归属');
    add('GET', '/api/sales/channels/:channelId/orders', [Role.SALES], ({ actor, params }) =>
        ({ body: app.sales.ordersOfChannel(actor, params.channelId) }), '查本渠道订单');
    add('POST', '/api/sales/reworks', [Role.SALES], ({ actor, body }) =>
        ({ body: app.rework.openCase(actor, body) }), '受理返工（修复/补制/全退货）');
    add('POST', '/api/sales/reworks/:caseId/link-replacement', [Role.SALES, Role.FACILITY], ({ actor, params, body }) =>
        ({ body: app.rework.linkReplacement(actor, { caseId: params.caseId, ...body }) }), '关联待确认补制件');
    add('POST', '/api/sales/reworks/:caseId/deliver-replacement', [Role.SALES, Role.FACILITY], ({ actor, params, body }) =>
        ({ body: app.rework.deliverReplacement(actor, { caseId: params.caseId, ...body }) }), '替换件发给既有买家（不另收款）');
    add('POST', '/api/sales/reworks/:caseId/close', [Role.SALES, Role.FACILITY], ({ actor, params, body }) =>
        ({ body: app.rework.closeReplacement(actor, { caseId: params.caseId, ...body }) }), '补制认号后结案');
    add('POST', '/api/sales/reworks/:caseId/full-return', [Role.SALES], ({ actor, params, body }) =>
        ({ body: app.rework.completeFullReturn(actor, { caseId: params.caseId, ...body }) }), '全部退货结案');
    add('POST', '/api/facility/reworks/:caseId/complete-repair', [Role.FACILITY], ({ actor, params, body }) =>
        ({ body: app.rework.completeRepair(actor, { caseId: params.caseId, ...body }) }), '修复完成归还原件');

    // 公开查验与买家订单（无需角色头/令牌头）
    add('GET', '/api/public/marks/:mark', null, ({ params }) =>
        ({ body: app.public.verifyMark(params.mark) }), '凭物理标记公开查验');
    add('GET', '/api/public/pools/:poolId/serials/:serial', null, ({ params }) =>
        ({ body: app.public.verifySerial(params.poolId, params.serial) }), '凭编号公开查验（含替换链）');
    add('GET', '/api/customer/orders/:orderId', null, ({ params, headers }) =>
        ({ body: app.rework.customerView({
            orderId: params.orderId,
            accessToken: headers['x-order-token'],
        }) }), '买家查自己订单：原件可否收回/在谁手中/待谁确认');

    return {
        describe: () => list.map(r => ({ method: r.method, pattern: r.regex.source.replace(/\^\(\?\=|\\\)|\^\(|\)\$|\^|\$/g, ''), description: r.description })),
        match(method, pathname) {
            for (const route of list) {
                if (route.method !== method) continue;
                const match = pathname.match(route.regex);
                if (match) {
                    return {
                        run: ctx => route.run({ ...ctx, pathMatch: match, paramNames: route.paramNames }),
                    };
                }
            }
            return null;
        },
    };
}

function readActor(request) {
    const role = request.headers['x-actor-role'];
    if (!role) return null;
    if (!Object.values(Role).includes(role)) {
        throw forbidden(`未知角色 ${role}`);
    }
    const partyId = request.headers['x-actor-party'];
    return { role, partyId: partyId ?? `anon-${role}` };
}

async function readJsonBody(request) {
    if (request.method === 'GET' || request.method === 'HEAD') return {};
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    if (!raw) return {};
    return JSON.parse(raw);
}

function sendError(response, error) {
    if (error instanceof DomainError || error.code) {
        const status = {
            'forbidden': 403,
            'not-found': 404,
            'conflict': 409,
            'validation-failed': 422,
            'duplicate-serial': 409,
        }[error.code] ?? 400;
        response.writeHead(status, JSON_HEADERS).end(JSON.stringify({
            error: error.code ?? 'domain-error',
            message: error.message,
            details: error.details ?? {},
        }));
        return;
    }
    if (error instanceof SyntaxError) {
        response.writeHead(400, JSON_HEADERS).end(JSON.stringify({ error: 'bad-json', message: error.message }));
        return;
    }
    response.writeHead(500, JSON_HEADERS).end(JSON.stringify({ error: 'internal', message: error.message }));
}
