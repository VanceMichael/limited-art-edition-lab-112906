/**
 * 业务错误。所有服务层拒绝都使用 DomainError，
 * 便于 HTTP 层统一映射为状态码，也便于入库侧区分“规则拒绝”与程序故障。
 */
export class DomainError extends Error {
    constructor(code, message, details = {}) {
        super(message);
        this.name = 'DomainError';
        this.code = code;
        this.details = details;
    }
}

export const notFound = (message, details) => new DomainError('not-found', message, details);
export const forbidden = (message, details) => new DomainError('forbidden', message, details);
export const conflict = (message, details) => new DomainError('conflict', message, details);
export const invalid = (message, details) => new DomainError('validation-failed', message, details);

export function assertDomain(condition, makeError) {
    if (!condition) throw makeError();
}
