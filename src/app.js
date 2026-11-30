/**
 * 应用容器：组装内存仓储与各角色服务，共享同一把时钟。
 */
import { MemoryStore } from './store.js';
import { ArtistService } from './artist-service.js';
import { WorkshopService } from './workshop-service.js';
import { SalesService } from './sales-service.js';
import { ReworkService } from './rework-service.js';
import { PublicService } from './public-service.js';

export function createApp(clock) {
    const store = new MemoryStore();
    return {
        store,
        clock: clock ?? (() => new Date().toISOString()),
        artist: new ArtistService(store, clock),
        workshop: new WorkshopService(store, clock),
        sales: new SalesService(store, clock),
        rework: new ReworkService(store, clock),
        public: new PublicService(store),
    };
}

export { MemoryStore } from './store.js';
export { DomainError } from './errors.js';
export * from './model.js';
