import type { Application } from 'express';
import type { Server } from 'node:http';
import type { Server as SocketIOServer } from 'socket.io';
import type { AdminTokenSet, AdminTokenStoreOptions } from '../../models/admin-token-store';
import type { PersistentTokenSet, PersistentTokenSetOptions } from './session-tokens';
export {};

const { createAdminTokenStore } = require('../../models/admin-token-store');
const { createPersistentTokenSet } = require('./session-tokens');
const adminStore = require('../../models/admin-store');

/**
 * AdminContext factory
 * Creates and holds all shared state for the admin server.
 *
 * 登录态持久化两边并存：
 * - upstream 的 admin-token-store（admin-tokens.json，哈希落盘，30 天）为新主存储；
 * - fork 原有的 session-tokens（admin-sessions.json，哈希落盘，7 天，绑定管理员凭据指纹）
 *   作为旧会话兼容层保留，升级前已登录的会话重启后仍有效，不必重新登录。
 * 默认（生产）路径把两者组合成一个 token 集合：写入/删除/清空双写双删，
 * 校验任一命中即通过；凭据指纹变化（改密等）时两边一并失效，
 * 保留 fork 原有的「改密踢掉所有会话」语义。
 */

export interface AdminContext {
    tokens: AdminTokenSet & Partial<Pick<PersistentTokenSet, 'snapshot'>>;
    app: Application | null;
    server: Server | null;
    io: SocketIOServer | null;
    provider: any;
}

export interface CreateAdminContextOptions {
    tokens?: AdminTokenSet;
    tokenStore?: AdminTokenStoreOptions;
    /** fork 旧会话存储；传 false 表示不启用旧会话兼容层。 */
    legacyTokens?: PersistentTokenSet | PersistentTokenSetOptions | false;
}

function currentCredentialFingerprint(): string {
    try {
        return String(adminStore.getCredentialFingerprint() || '');
    } catch {
        return '';
    }
}

function createCompositeTokenSet(
    primary: AdminTokenSet,
    legacy: PersistentTokenSet,
): AdminTokenSet & Pick<PersistentTokenSet, 'snapshot'> {
    let fingerprint = currentCredentialFingerprint();

    // 凭据在进程运行期间变更（改密/重置）时，upstream 存储本身不感知指纹，
    // 这里统一把两边的会话一起清掉，避免旧 token 在新密码下继续有效。
    const syncFingerprint = (): void => {
        const next = currentCredentialFingerprint();
        if (next && fingerprint && next !== fingerprint) {
            primary.clear();
            legacy.clear();
        }
        if (next) fingerprint = next;
    };

    const api: AdminTokenSet & Pick<PersistentTokenSet, 'snapshot'> = {
        has(token: string): boolean {
            syncFingerprint();
            return primary.has(token) || legacy.has(token);
        },
        add(token: string): unknown {
            syncFingerprint();
            primary.add(token);
            legacy.add(token);
            return api;
        },
        delete(token: string): boolean {
            syncFingerprint();
            const removedPrimary = primary.delete(token);
            const removedLegacy = legacy.delete(token);
            return removedPrimary || removedLegacy;
        },
        clear(): void {
            primary.clear();
            legacy.clear();
            fingerprint = currentCredentialFingerprint() || fingerprint;
        },
        get size(): number {
            syncFingerprint();
            // 两边大体重叠（双写），取较大值近似会话数，避免重复计数。
            return Math.max(primary.size, legacy.size);
        },
        snapshot(): { has: (token: string) => boolean } {
            syncFingerprint();
            const legacySnapshot = legacy.snapshot();
            return {
                has: (token: string): boolean => primary.has(token) || legacySnapshot.has(token),
            };
        },
    };

    return api;
}

function createAdminContext(dataProvider: any, options: CreateAdminContextOptions = {}): AdminContext {
    let tokens: AdminContext['tokens'];
    if (options.tokens) {
        tokens = options.tokens;
    } else if (options.legacyTokens === false || (options.tokenStore && !options.legacyTokens)) {
        // 只显式指定 tokenStore（自定义路径/测试隔离）时只用 upstream 存储，
        // 不混入 fork 旧会话文件，保证 size/has 只反映该存储；
        // 同时指定 legacyTokens 时则按生产路径组合两者（便于测试复合逻辑）。
        tokens = createAdminTokenStore(options.tokenStore);
    } else {
        const primary: AdminTokenSet = createAdminTokenStore(options.tokenStore);
        const legacy: PersistentTokenSet = (options.legacyTokens
            && typeof (options.legacyTokens as PersistentTokenSet).has === 'function')
            ? options.legacyTokens as PersistentTokenSet
            : createPersistentTokenSet(options.legacyTokens || undefined);
        tokens = createCompositeTokenSet(primary, legacy);
    }
    return {
        tokens,
        app: null,
        server: null,
        io: null,
        provider: dataProvider,
    };
}

module.exports = { createAdminContext };
