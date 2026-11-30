/**
 * 业务台入口：启动时把 data/ 来源记录入库到内存领域模型，
 * 然后对外提供四方协作的业务 API。资料台（tools/records.mjs）保持原样独立运行。
 *
 * 默认 8091 端口，可用 PORT 覆盖。
 */
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { createBusinessHandler } from '../src/http.js';
import { buildAppFromSources } from '../src/ingest.js';

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const port = Number(process.env.PORT ?? 8091);
    const { app, report } = await buildAppFromSources();
    const server = createServer(createBusinessHandler(app));
    server.listen(port, '127.0.0.1', () => {
        console.log(`业务台 http://127.0.0.1:${server.address().port}/api`);
        console.log(`入库版额池 ${Object.keys(report.poolIds).length} 个，作品 ${Object.keys(report.pieceIds).length} 件，未决异常 ${report.anomalies.length} 条`);
    });
}
