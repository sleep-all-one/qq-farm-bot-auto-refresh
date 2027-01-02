import type { Application, Request, Response } from 'express';
import type { OfflineReminderChannel } from '../../types/config';
import type { AdminContext } from './context';
import {
    isStaleChannelList, normalizePushChannel, normalizePushFormat, normalizePushParams, PUSHOO_CHANNELS,
    readPushChannels, singlePushChannel, validatePushChannelConfig,
} from '../../config/push-channels';
export {};

/**
 * Account CRUD routes, account-logs, logs, and settings routes.
 */

const store = require('../../models/store');
const { readLedger } = require('../../services/currency-ledger');
const { readFarmLedger, readRanchLedger, readRestaurantLedger } = require('../../services/operation-ledger');
const { peekCredentialTicket, consumeCredentialTicket } = require('./wx-login-routes');
const { pushChannelError, sendPushChannels } = require('../../services/push');
const { addOrUpdateAccount, deleteAccount } = store;
const { resolveAccountSaveIntent } = require('../../services/account-save-intent');
const { findAccountByRef } = require('../../services/account-resolver');
const { updateRuntimeConfig, getRuntimeConfig, getDefaultSystemConfig, getDevicePresets, getTimeZoneOptions } = require('../../config/config');
const { formatSystemDateTime24 } = require('../../utils/utils');
const { bindWxCredentialFromCode, peekWxCredentialOpenid } = require('../../services/wx-login/credential-binding');
const { DEFAULT_WX_KICKOUT_RELOGIN } = require('../../services/wx-login/reconnect-config');
const { accountKey } = require('../../services/ledger-store');

const {
    getAccId,
    getAccountIds,
    handleApiError,
    getAccountList,
    resolveAccId,
} = require('./middleware');

function publicAccounts(data: any): any {
    return { ...data, accounts: (data.accounts || []).map((account: any) => {
        const { loginBuffer, refreshtoken, accesstoken, ...visible } = account;
        return { ...visible, wxAutoRefreshAvailable: account.wxAutoRefreshAvailable ?? !!(account.wxid && loginBuffer) };
    }) };
}

function mountAccountRoutes(app: Application, ctx: AdminContext): void {

    // API: 账号管理
    app.get('/api/accounts', (req: Request, res: Response) => {
        try {
            const data = ctx.provider.getAccounts();
            res.json({ ok: true, data: data?.accounts ? publicAccounts(data) : data });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 导出账号自动化配置（严格脱敏，不包含任何登录凭据或身份标识）
    app.get('/api/accounts/config-export', (req: Request, res: Response) => {
        try {
            const rawScope = String(req.query.scope || 'all').trim().toLowerCase();
            const scope = rawScope === 'stopped' ? 'stopped' : 'all';
            const rawAccounts = getAccountList(ctx);
            const filtered = scope === 'stopped'
                ? rawAccounts.filter((acc: any) => !(acc && acc.running))
                : rawAccounts;
            const accounts = filtered.map((acc: any) => {
                const id = String((acc && acc.id) || '');
                return {
                    id,
                    name: String((acc && (acc.name || acc.nick)) || id),
                    platform: String((acc && acc.platform) || 'qq'),
                    running: !!(acc && acc.running),
                    config: store.getAccountConfigSnapshot(id),
                };
            });
            res.json({
                ok: true,
                data: {
                    version: 1,
                    exportedAt: new Date().toISOString(),
                    accounts,
                },
            });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 更新账号备注（兼容旧接口）
    app.post('/api/account/remark', (req: Request, res: Response) => {
        try {
            const body = (req.body && typeof req.body === 'object') ? req.body : {};
            const rawRef = body.id || body.accountId || body.uin || req.headers['x-account-id'];
            const accountList = getAccountList(ctx);
            const target = findAccountByRef(accountList, rawRef);
            if (!target || !target.id) {
                return res.status(404).json({ ok: false, error: 'Account not found' });
            }

            const remark = String(body.remark !== undefined ? body.remark : body.name || '').trim();
            if (!remark) {
                return res.status(400).json({ ok: false, error: 'Missing remark' });
            }

            const accountId = String(target.id);
            const data = addOrUpdateAccount({ id: accountId, name: remark });
            if (ctx.provider && typeof ctx.provider.setRuntimeAccountName === 'function') {
                ctx.provider.setRuntimeAccountName(accountId, remark);
            }
            if (ctx.provider && ctx.provider.addAccountLog) {
                ctx.provider.addAccountLog('update', `更新账号备注: ${remark}`, accountId, remark);
            }
            res.json({ ok: true, data: data?.accounts ? publicAccounts(data) : data });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/accounts', async (req: Request, res: Response) => {
        try {
            const rawBody = (req.body && typeof req.body === 'object') ? req.body : {};
            const requestedName = typeof rawBody.name === 'string' ? rawBody.name.trim() : '';
            const body = typeof rawBody.name === 'string' ? { ...rawBody, name: requestedName } : rawBody;
            if (!requestedName) {
                return res.status(400).json({ ok: false, error: '账号备注不能为空' });
            }
            const visibleAccounts = getAccountList(ctx);
            // 备注名可重复，不能当作账号身份键；重新登录只认显式 id 或平台内的稳定身份。
            // 微信扫码的 openid 从后端交接凭据读取（前端拿不到长凭据），QQ 有 uin/gid 时同样参与判重。
            const ticketCredentials = body.wxCredentialTicket ? peekCredentialTicket(String(body.wxCredentialTicket), String(body.code || '')) : null;
            const credentialOpenid = String(ticketCredentials?.wxid || peekWxCredentialOpenid(body.code) || '').trim();
            const identityOf = (account: any) => {
                const id = String((account && account.id) || '');
                let openid = String((account && (account.openid || account.wxid)) || '').trim();
                if (!openid && id) {
                    try {
                        const { wxCredentialStore } = require('../../services/wx-login/credential-store');
                        openid = String(wxCredentialStore.get(id)?.openid || '').trim();
                    } catch { openid = ''; }
                }
                return {
                    platform: account && account.platform,
                    gid: account && account.gid,
                    openid,
                    uin: (account && (account.uin || account.qq)) || '',
                };
            };
            const saveIntent = resolveAccountSaveIntent({
                requestedId: body.id,
                requestedName,
                accounts: visibleAccounts,
                identity: {
                    platform: body.platform,
                    gid: body.gid,
                    openid: credentialOpenid || body.openid || body.wxid,
                    uin: body.uin,
                    qq: body.qq,
                },
                identityOf,
            });
            const updateRef = saveIntent.updateId;
            const isUpdate = saveIntent.isUpdate;

            const resolvedUpdateId = isUpdate ? resolveAccId(ctx, updateRef) : '';
            const payload: any = isUpdate ? { ...body, id: resolvedUpdateId || String(updateRef) } : { ...body };
            const existingAccount = isUpdate
                ? (ctx.provider.getAccounts().accounts || []).find((item: any) => String(item && item.id) === String(payload.id)) || null
                : null;
            if (saveIntent.match === 'identity') {
                // 同一游戏账号重新登录：保留用户自己起的备注，只更新凭据与身份字段。
                if (existingAccount && existingAccount.name) payload.name = existingAccount.name;
                if (saveIntent.identity.openid) payload.openid = saveIntent.identity.openid;
                if (saveIntent.identity.gid) payload.gid = saveIntent.identity.gid;
            } else if (!isUpdate && saveIntent.identity.openid) {
                // 新建微信账号时把 openid 落库，下次扫码才能按身份判重而不是靠备注名。
                payload.openid = saveIntent.identity.openid;
            }
            let wasRunning = false;
            if (isUpdate && ctx.provider.isAccountRunning) {
                wasRunning = ctx.provider.isAccountRunning(payload.id);
            }

            // 检查是否仅修改了备注信息
            let onlyRemarkChanged = false;
            if (isUpdate && existingAccount) {
                // 检查 payload 中是否只包含 id 和 name 字段
                const payloadKeys = Object.keys(payload);
                const onlyIdAndName = payloadKeys.length === 2 && payloadKeys.includes('id') && payloadKeys.includes('name');
                if (onlyIdAndName) {
                    onlyRemarkChanged = true;
                }
            }

            const ticket = String(body.wxCredentialTicket || '');
            // Credential fields are accepted only from this server's scan flow.
            for (const key of ['wxid', 'loginBuffer', 'refreshtoken', 'accesstoken']) delete payload[key];
            if (ticket) {
                if (payload.platform !== 'wx') return res.status(400).json({ ok: false, error: '微信凭证只能绑定微信账号' });
                Object.assign(payload, peekCredentialTicket(ticket, String(payload.code || '')));
            }
            const knownIds = new Set((store.getAccounts().accounts || []).map((entry: any) => String(entry.id)));
            const data = addOrUpdateAccount(payload);
            if (ticket) consumeCredentialTicket(ticket);
            const createdAccount = (data.accounts || []).find((entry: any) => !knownIds.has(String(entry.id))) || null;
            const savedAccountId = isUpdate ? String(payload.id) : String((createdAccount || data.accounts.at(-1) || {}).id || '');
            const accountName = payload.name || '';
            if (ctx.provider.addAccountLog) {
                ctx.provider.addAccountLog(
                    isUpdate ? 'update' : 'add',
                    isUpdate
                        ? saveIntent.match === 'identity'
                            ? `重新登录账号（游戏身份匹配）: ${accountName || savedAccountId}`
                            : `更新账号: ${accountName || savedAccountId}`
                        : saveIntent.duplicateName
                            ? `添加账号（存在同名备注，已创建新账号）: ${accountName || savedAccountId}`
                            : `添加账号: ${accountName || savedAccountId}`,
                    savedAccountId,
                    accountName
                );
            }
            // 账号已落盘，凭据绑定和自动启动都属于附加动作；它们失败不能让整个请求失败，
            // 否则前端重试会重复建号，且一次性 Code 的交接凭据已被消费。
            const reportFailure = (action: string, error: any) => {
                if (ctx.provider.addAccountLog) {
                    ctx.provider.addAccountLog(action, String(error?.message || error), savedAccountId, accountName);
                }
            };
            // 新建账号时尝试自动恢复 30 天内归档的自动化配置（在启动 worker 之前生效）。
            let configRestored = false;
            let configRestoredBy: 'identity' | 'name' | '' = '';
            if (!isUpdate && savedAccountId) {
                try {
                    const restored = store.restoreArchivedAccountConfig({
                        platform: payload.platform,
                        gid: saveIntent.identity.gid || payload.gid,
                        openid: saveIntent.identity.openid || payload.openid,
                        uin: saveIntent.identity.uin || payload.uin || payload.qq,
                        name: payload.name,
                    });
                    if (restored && restored.config) {
                        store.setAccountConfigSnapshot(savedAccountId, restored.config, true);
                        configRestored = true;
                        configRestoredBy = restored.matchedBy;
                        if (ctx.provider.addAccountLog) {
                            ctx.provider.addAccountLog(
                                'config_restore',
                                `自动恢复归档配置（${restored.matchedBy === 'identity' ? '身份匹配' : '同名回退'}）`,
                                savedAccountId,
                                accountName
                            );
                        }
                    }
                } catch (e: any) {
                    reportFailure('config_restore_failed', new Error(`自动恢复归档配置失败: ${e?.message || String(e)}`));
                }
            }
            // 微信扫码产生的长凭据只在后端交接；前端拿到的仍只有一次性 Code。
            let credentialStatus: any = null;
            try {
                credentialStatus = bindWxCredentialFromCode(savedAccountId, payload.code, payload);
                if (credentialStatus && typeof ctx.provider.onWxCredentialBound === 'function') {
                    ctx.provider.onWxCredentialBound(savedAccountId, credentialStatus);
                    if (ctx.provider.addAccountLog) {
                        ctx.provider.addAccountLog('wx_credential_bound', `账号 ${accountName || savedAccountId} 已启用微信被踢自动连回`, savedAccountId, accountName);
                    }
                }
            } catch (e: any) {
                reportFailure('wx_credential_bind_failed', new Error(`微信自动连回凭据保存失败，请重新扫码: ${e?.message || String(e)}`));
            }
            // 如果是新增，自动启动；身份命中已有账号时视作用户重新登录，未运行则拉起。
            try {
                if (!isUpdate) {
                    const newAcc = createdAccount || data.accounts.at(-1);
                    // 扫码刚拿到的 Code 是全新的，无需再换一次。
                    if (newAcc) await ctx.provider.startAccount(newAcc.id, true);
                } else if (wasRunning && !onlyRemarkChanged) {
                    // 如果是更新，且之前在运行，且不是仅修改备注，则重启
                    await ctx.provider.restartAccount(payload.id, !!payload.code);
                } else if (!wasRunning && saveIntent.match === 'identity') {
                    await ctx.provider.startAccount(payload.id, true);
                }
            } catch (e: any) {
                reportFailure('start_failed', new Error(`账号自动启动/重启失败，请手动启动: ${e?.message || String(e)}`));
            }
            res.json({
                ok: true,
                data: data?.accounts ? publicAccounts(data) : data,
                duplicateName: saveIntent.duplicateName,
                // 前端据此提示「这是同一游戏账号，已更新凭据」，不再依赖备注名判断。
                match: saveIntent.match,
                relogin: saveIntent.match === 'identity',
                matchedAccountId: saveIntent.match === 'identity' ? savedAccountId : '',
                wxAutoReconnectReady: !!credentialStatus || !!(payload.wxid && payload.loginBuffer),
                configRestored,
                ...(configRestored ? { configRestoredBy } : {}),
            });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.delete('/api/accounts/:id', async (req: Request, res: Response) => {
        try {
            const resolvedId = resolveAccId(ctx, req.params.id) || String(req.params.id || '');

            const before = ctx.provider.getAccounts();
            const target = findAccountByRef(before.accounts || [], req.params.id);
            let openid = String((target && target.openid) || '').trim();
            if (!openid && resolvedId) {
                try {
                    const { wxCredentialStore } = require('../../services/wx-login/credential-store');
                    openid = String(wxCredentialStore.get(resolvedId)?.openid || '').trim();
                } catch {
                    openid = '';
                }
            }
            await ctx.provider.stopAccount(resolvedId);
            const data = deleteAccount(resolvedId, { openid });
            if (typeof ctx.provider.onWxAccountDeleted === 'function') {
                ctx.provider.onWxAccountDeleted(resolvedId);
            }
            if (ctx.provider.addAccountLog) {
                ctx.provider.addAccountLog('delete', `删除账号: ${(target && target.name) || req.params.id}`, resolvedId, target ? target.name : '');
            }
            res.json({ ok: true, data: data?.accounts ? publicAccounts(data) : data });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 账号日志
    app.get('/api/account-logs', (req: Request, res: Response) => {
        try {
            const limit = Number.parseInt(req.query.limit as string) || 100;
            let list: any[] = ctx.provider.getAccountLogs ? ctx.provider.getAccountLogs(limit) : [];
            if (!Array.isArray(list)) list = [];

            // 与当前 web 前端保持一致：直接返回数组
            res.json(list);
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 日志
    app.get('/api/logs', (req: Request, res: Response) => {
        const queryAccountIdRaw = (req.query.accountId || '').toString().trim();
        const id = queryAccountIdRaw ? (queryAccountIdRaw === 'all' ? '' : resolveAccId(ctx, queryAccountIdRaw)) : getAccId(ctx, req);
        // 如果没有指定账号ID，获取所有账号的日志
        if (!id) {
            const accountIds = getAccountIds(ctx);
            const allLogs: any[] = [];
            const options = {
                limit: Number.parseInt(req.query.limit as string) || 100,
                tag: req.query.tag || '',
                module: req.query.module || '',
                event: req.query.event || '',
                keyword: req.query.keyword || '',
                isWarn: req.query.isWarn,
                timeFrom: req.query.timeFrom || '',
                timeTo: req.query.timeTo || '',
                scene: req.query.scene || '',
            };

            for (const accId of accountIds) {
                const logs = ctx.provider.getLogs(accId, options);
                if (Array.isArray(logs)) {
                    allLogs.push(...logs);
                }
            }

            // 按时间排序并限制数量
            allLogs.sort((a: any, b: any) => (b.time || 0) - (a.time || 0));
            const limitedLogs = allLogs.slice(0, options.limit);

            return res.json({ ok: true, data: limitedLogs });
        }

        // 指定了账号ID且通过权限检查，返回该账号的日志
        const options = {
            limit: Number.parseInt(req.query.limit as string) || 100,
            tag: req.query.tag || '',
            module: req.query.module || '',
            event: req.query.event || '',
            keyword: req.query.keyword || '',
            isWarn: req.query.isWarn,
            timeFrom: req.query.timeFrom || '',
            timeTo: req.query.timeTo || '',
            scene: req.query.scene || '',
        };
        const list = ctx.provider.getLogs(id, options);
        res.json({ ok: true, data: list });
    });

    // API: 清空当前账号运行日志
    app.delete('/api/logs', (req: Request, res: Response) => {
        const id = getAccId(ctx, req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });

        try {
            const data = ctx.provider.clearLogs(id);

            if (ctx.io && ctx.provider && typeof ctx.provider.getLogs === 'function') {
                const accountLogs = ctx.provider.getLogs(id, { limit: 100 });
                ctx.io.to(`account:${id}`).emit('logs:snapshot', {
                    accountId: id,
                    logs: Array.isArray(accountLogs) ? accountLogs : [],
                });

                const allLogs = ctx.provider.getLogs('', { limit: 100 });
                ctx.io.to('account:all').emit('logs:snapshot', {
                    accountId: 'all',
                    logs: Array.isArray(allLogs) ? allLogs : [],
                });
            }

            res.json({ ok: true, data: data?.accounts ? publicAccounts(data) : data });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 设置页统一保存（单次写入；运行中账号等待 worker revision ACK）
    app.post('/api/settings/save', async (req: Request, res: Response) => {
        const id = getAccId(ctx, req);
        if (!id) {
            return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        }

        try {
            const rawBody = (req.body && typeof req.body === 'object') ? { ...req.body } : {};
            const hasMainId = Object.hasOwn(rawBody, 'altBindMainAccountId');
            const currentMainId = typeof store.getAltBindMainAccountId === 'function'
                ? store.getAltBindMainAccountId(id)
                : '';
            const targetMainId = hasMainId ? String(rawBody.altBindMainAccountId ?? '').trim() : currentMainId;
            if (hasMainId) {
                rawBody.altBindMainAccountId = targetMainId;
            }
            if (targetMainId) {
                if (targetMainId === String(id)) {
                    return res.status(400).json({ ok: false, error: '不能将账号绑定为自己的大号' });
                }
                // 沿 altBindMainAccountId 向上追溯检测循环绑定链（如 A->B->A 或 A->B->C->A）。
                const visited = new Set<string>([String(id)]);
                let cursor = targetMainId;
                while (cursor) {
                    if (visited.has(cursor)) {
                        return res.status(400).json({ ok: false, error: '不能形成循环绑定关系' });
                    }
                    visited.add(cursor);
                    cursor = typeof store.getAltBindMainAccountId === 'function'
                        ? store.getAltBindMainAccountId(cursor)
                        : '';
                }
            } else if (hasMainId || Object.hasOwn(rawBody, 'altWaitStealEnabled')) {
                rawBody.altWaitStealEnabled = false;
            }
            const data = await ctx.provider.saveSettings(id, rawBody);
            const unconfirmed = data && data.status === 'unconfirmed';
            res.status(unconfirmed ? 202 : 200).json({
                ok: !unconfirmed,
                saved: !!(data && data.saved),
                stopped: !!(data && data.status === 'stopped'),
                confirmed: !!(data && data.confirmed),
                unconfirmed: !!unconfirmed,
                status: data?.status,
                code: unconfirmed ? data.confirmationError?.code : undefined,
                error: unconfirmed ? (data.confirmationError?.message || '配置已保存，但 worker 尚未确认应用') : undefined,
                data: data || {},
            });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 设置面板主题
    app.post('/api/settings/theme', async (req: Request, res: Response) => {
        try {
            const theme = String((req.body || {}).theme || '');
            const data = await ctx.provider.setUITheme(theme);
            res.json({ ok: true, data: data || {} });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    function entryError(entry: OfflineReminderChannel & { params?: Record<string, string> }, required: boolean): string {
        if (!PUSHOO_CHANNELS.has(entry.channel)) return '不支持的推送渠道';
        return (required ? validatePushChannelConfig(entry) : '') || pushChannelError(entry, false);
    }

    function channelListError(entries: unknown): string {
        if (!Array.isArray(entries)) return '推送渠道列表格式无效';
        const seen = new Set<string>();
        for (const raw of entries) {
            if (!raw || typeof raw !== 'object' || typeof raw.enabled !== 'boolean') return '推送渠道配置格式无效';
            const entry = normalizePushChannel(raw);
            if (seen.has(entry.channel)) return '推送渠道重复';
            seen.add(entry.channel);
            const error = entryError(entry, entry.enabled);
            if (error) return error;
        }
        return '';
    }

    app.post('/api/settings/offline-reminder', (req: Request, res: Response) => {
        try {
            const body = req.body || {};
            if (Object.hasOwn(body, 'notificationTypes')) {
                const types = body.notificationTypes;
                if (!types || typeof types !== 'object' || Array.isArray(types) || Object.values(types).some(value => typeof value !== 'boolean')) {
                    return res.status(400).json({ ok: false, error: '通知类型的开关值无效' });
                }
            }
            let error = '';
            if (String(body.channel || '').trim().toLowerCase() === 'none') {
                // 未配置推送渠道：静默保存，不校验渠道完整性。
            } else if (String(body.channel || '').trim().toLowerCase() === 'smtp') {
                // SMTP 字段在配置顶层，不走 channels[] 的渠道校验；
                // 即使回传了 channels[]（与 smtp 并行发送）也要先校验邮件字段。
                const cfg = { ...store.getOfflineReminder(), ...body };
                error = validatePushChannelConfig({ ...cfg, channel: 'smtp' });
            } else if (Object.hasOwn(body, 'channels') && !isStaleChannelList(body)) {
                error = channelListError(body.channels);
            } else if (Object.hasOwn(body, 'enabled')) {
                if (typeof body.enabled !== 'boolean' || !body.channel) {
                    error = '请指定要修改的渠道和启用状态';
                } else {
                    error = entryError(singlePushChannel(store.getOfflineReminder(), body), body.enabled);
                }
            } else if (['channel', 'endpoint', 'token', 'secret', 'params'].some(key => Object.hasOwn(body, key))) {
                const saved = store.getOfflineReminder();
                const entry = singlePushChannel(saved, body);
                error = entryError(entry, entry.channel !== saved.channel);
            }
            if (error) return res.status(400).json({ ok: false, error });
            const data = store.setOfflineReminder(body);
            // 推送配置是全局配置，保存后需要同步给运行中的 Worker（商人到货巡查等判断）。
            try {
                ctx.provider?.broadcastConfig?.('');
            } catch { /* Worker 同步失败不影响配置落盘 */ }
            res.json({ ok: true, data });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // 指定渠道时只测试该渠道，草稿参数不写入配置。
    app.post('/api/settings/offline-reminder/test', async (req: Request, res: Response) => {
        try {
            const body = (req.body && typeof req.body === 'object') ? req.body : {};
            const saved = store.getOfflineReminder();
            const cfg = { ...(saved || {}), ...body };
            // SMTP 是上游新增的单渠道邮件推送，字段在配置顶层而非 channels[] 里；
            // 请求显式指定 channel=smtp（Web 表单会回传 channels[]）或未传列表且已存
            // channel=smtp 时单独走邮件发送；只传 channels[] 时以该列表为准。
            if (String(cfg.channel || '').trim().toLowerCase() === 'none' && !Object.hasOwn(body, 'channels')) return res.status(400).json({ ok: false, error: '请先选择并配置推送渠道' });
            const smtpSelected = String(body.channel || '').trim().toLowerCase() === 'smtp'
                || (!Object.hasOwn(body, 'channels')
                    && String(cfg.channel || '').trim().toLowerCase() === 'smtp');
            const smtpCfg = {
                smtpHost: String(cfg.smtpHost || '').trim(),
                smtpPort: Number.parseInt(cfg.smtpPort, 10) || 465,
                smtpUser: String(cfg.smtpUser || '').trim(),
                smtpPass: String(cfg.smtpPass || '').trim(),
                senderName: String(cfg.senderName || '').trim(),
                recipientEmail: String(cfg.recipientEmail || '').trim(),
            };
            const params = normalizePushParams(cfg.params);
            const single = ['channel', 'endpoint', 'token', 'secret', 'params'].some(key => Object.hasOwn(body, key));
            let targets: OfflineReminderChannel[] = [];
            if (smtpSelected) {
                const error = validatePushChannelConfig({ channel: 'smtp', ...smtpCfg });
                if (error) return res.status(400).json({ ok: false, error });
            } else if (single) {
                // 单渠道草稿的 params 以请求为准；请求没带时用顶层已存 params，
                // 两者都没有才保留 channels[] 里该渠道已存的 params。
                const draft = (Object.hasOwn(body, 'params') || Object.keys(params).length)
                    ? { ...body, params }
                    : body;
                const entry = singlePushChannel(saved, draft);
                const error = entryError(entry, true);
                if (error) return res.status(400).json({ ok: false, error });
                targets = [entry];
            } else {
                if (Object.hasOwn(body, 'channels')) {
                    const error = channelListError(body.channels);
                    if (error) return res.status(400).json({ ok: false, error });
                }
                targets = readPushChannels(body.channels ? body : saved).filter(entry => entry.enabled);
                if (!targets.length) return res.status(400).json({ ok: false, error: '请先配置并启用推送渠道' });
            }

            const title = String(cfg.title || '').trim() || '账号下线提醒';
            const emailContent = String(cfg.emailContent || '').trim();
            const msg = (smtpSelected && emailContent) ? emailContent : (String(cfg.msg || '').trim() || '账号下线');
            const ts = formatSystemDateTime24();
            let results: any[];
            if (smtpSelected) {
                const { sendPushooMessage } = require('../../services/push');
                const ret = await sendPushooMessage({
                    channel: 'smtp',
                    format: normalizePushFormat('smtp', cfg.pushFormat),
                    ...smtpCfg,
                    title: `${title}（测试）`,
                    content: `${msg}\n\n这是一条下线提醒测试消息。\n时间: ${ts}`,
                });
                results = [{ ...(ret || {}), channel: 'smtp', ok: !!ret?.ok, msg: ret?.msg || '推送失败：无返回结果' }];
            } else {
                results = await sendPushChannels(targets, { title: `${title}（测试）`, content: `${msg}\n\n这是一条通知测试消息。\n时间: ${ts}`, format: cfg.pushFormat });
            }
            if (single || smtpSelected) {
                const [result] = results;
                const message = result.fallbackUsed
                    ? `推送成功（${result.requestedFormat === 'markdown' ? 'Markdown' : 'HTML'} 发送失败，已回退纯文本）`
                    : result.msg;
                return result.ok
                    ? res.json({ ok: true, data: result, message })
                    : res.status(400).json({ ok: false, error: result.msg, data: result });
            }
            const data = results.map(({ channel, ok, msg, fallbackUsed, requestedFormat }) => ({ channel, ok, msg, fallbackUsed, requestedFormat }));
            const sent = data.filter(result => result.ok).length;
            if (!sent) return res.status(400).json({ ok: false, error: data.map(r => `${r.channel}: ${r.msg}`).join('；'), data });
            return res.json({ ok: true, message: `测试完成，${sent}/${data.length} 个渠道成功`, data });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 获取配置
    app.get('/api/settings', async (req: Request, res: Response) => {
        try {
            const id = getAccId(ctx, req);
            // 直接从主进程的 store 读取，确保即使账号未运行也能获取配置
            const intervals = id ? store.getIntervals(id) : {};
            const strategy = id ? store.getPlantingStrategy(id) : null;
            const preferredSeed = id ? store.getPreferredSeed(id) : null;
            const friendQuietHours = id ? store.getFriendQuietHours(id) : null;
            const accountConfig = store.getConfigSnapshot(id);
            const autoCodeRefresh = accountConfig.autoCodeRefresh;
            const emailClaimHour = accountConfig.emailClaimHour;
            const automation = id ? store.getAutomation(id) : {};
            const stealDelaySeconds = id && (typeof store.getStealDelaySeconds === 'function') ? store.getStealDelaySeconds(id) : 0;
            const stealBlacklist = id && (typeof store.getStealBlacklist === 'function') ? store.getStealBlacklist(id) : [];
            const stealMatureDelayMinutes = id && (typeof store.getStealMatureDelayMinutes === 'function') ? store.getStealMatureDelayMinutes(id) : 0;
            const plantOrderRandom = id && (typeof store.getPlantOrderRandom === 'function') ? store.getPlantOrderRandom(id) : false;
            const plantDelaySeconds = id && (typeof store.getPlantDelaySeconds === 'function') ? store.getPlantDelaySeconds(id) : 0;
            const fertilizerBuyOrganicCount = id && (typeof store.getFertilizerBuyOrganicCount === 'function') ? store.getFertilizerBuyOrganicCount(id) : 0;
            const fertilizerBuyOrganicThresholdHours = id && (typeof store.getFertilizerBuyOrganicThresholdHours === 'function') ? store.getFertilizerBuyOrganicThresholdHours(id) : 10;
            const fertilizerBuyNormalCount = id && (typeof store.getFertilizerBuyNormalCount === 'function') ? store.getFertilizerBuyNormalCount(id) : 0;
            const fertilizerBuyNormalThresholdHours = id && (typeof store.getFertilizerBuyNormalThresholdHours === 'function') ? store.getFertilizerBuyNormalThresholdHours(id) : 10;
            const fertilizerBuyCheckIntervalMinutes = id && (typeof store.getFertilizerBuyCheckIntervalMinutes === 'function') ? store.getFertilizerBuyCheckIntervalMinutes(id) : 30;
            const bagSeedPriority = id && (typeof store.getBagSeedPriority === 'function') ? store.getBagSeedPriority(id) : [];
            const bagSeedMultiLandReservationEnabled = id && (typeof store.getBagSeedMultiLandReservationEnabled === 'function') ? store.getBagSeedMultiLandReservationEnabled(id) : false;
            const bagSeedLandTypes = id && (typeof store.getBagSeedLandTypes === 'function') ? store.getBagSeedLandTypes(id) : {};
            const bagSeedFallbackStrategy = id && (typeof store.getBagSeedFallbackStrategy === 'function') ? store.getBagSeedFallbackStrategy(id) : 'level';
            const autoAcceptFriendMinLevel = id && (typeof store.getAutoAcceptFriendMinLevel === 'function') ? store.getAutoAcceptFriendMinLevel(id) : 0;
            const autoAcceptRequireOwnLevel = id && (typeof store.getAutoAcceptRequireOwnLevel === 'function') ? store.getAutoAcceptRequireOwnLevel(id) : false;
            const autoAcceptHarvestStealEnabled = id && (typeof store.getAutoAcceptHarvestStealEnabled === 'function') ? store.getAutoAcceptHarvestStealEnabled(id) : true;
            const autoAcceptHarvestStealHarvest = id && (typeof store.getAutoAcceptHarvestStealHarvest === 'function') ? store.getAutoAcceptHarvestStealHarvest(id) : 8;
            const autoAcceptHarvestStealSteal = id && (typeof store.getAutoAcceptHarvestStealSteal === 'function') ? store.getAutoAcceptHarvestStealSteal(id) : 1;
            const altBindMainAccountId = id && (typeof store.getAltBindMainAccountId === 'function') ? store.getAltBindMainAccountId(id) : '';
            const altWaitStealEnabled = id && (typeof store.isAltWaitStealEnabled === 'function') ? store.isAltWaitStealEnabled(id) : false;
            const altWaitStealTimeoutMinutes = id && (typeof store.getAltWaitStealTimeoutMinutes === 'function') ? store.getAltWaitStealTimeoutMinutes(id) : 15;
            const ui = store.getUI();
            const offlineReminder = store.getOfflineReminder
                ? store.getOfflineReminder()
                : { channel: 'none', endpoint: '', token: '', secret: '', title: '账号下线提醒', msg: '账号下线', offlineDeleteSec: 0 };
            res.json({ ok: true, data: { ...accountConfig, intervals, strategy, preferredSeed, friendQuietHours, automation, autoCodeRefresh, emailClaimHour, stealDelaySeconds, stealBlacklist, stealMatureDelayMinutes, plantOrderRandom, plantDelaySeconds, fertilizerBuyOrganicCount, fertilizerBuyOrganicThresholdHours, fertilizerBuyNormalCount, fertilizerBuyNormalThresholdHours, fertilizerBuyCheckIntervalMinutes, bagSeedPriority, bagSeedMultiLandReservationEnabled, bagSeedLandTypes, bagSeedFallbackStrategy, autoAcceptFriendMinLevel, autoAcceptRequireOwnLevel, autoAcceptHarvestStealEnabled, autoAcceptHarvestStealHarvest, autoAcceptHarvestStealSteal, altBindMainAccountId, altWaitStealEnabled, altWaitStealTimeoutMinutes, ui, offlineReminder } });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 获取默认配置
    app.get('/api/settings/default', (_req: Request, res: Response) => {
        try {
            const defaultConfig = store.getDefaultAccountConfig ? store.getDefaultAccountConfig() : null;
            if (!defaultConfig) {
                return res.status(500).json({ ok: false, error: '无法获取默认配置' });
            }
            res.json({ ok: true, data: defaultConfig });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.get('/api/settings/device-presets', (_req: Request, res: Response) => {
        try {
            res.json({ ok: true, data: getDevicePresets() });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.get('/api/settings/system-config', (_req: Request, res: Response) => {
        try {
            res.json({
                ok: true,
                data: {
                    saved: store.getSystemConfig(),
                    default: getDefaultSystemConfig(),
                    current: getRuntimeConfig(),
                    timeZones: getTimeZoneOptions(),
                    loginSettings: store.getLoginSettings
                        ? store.getLoginSettings()
                        : { wechatQrLogin: true, qqQrLogin: false, napCatEndpoint: '', napCatSignature: '' },
                },
            });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.get('/api/settings/login-config', (_req: Request, res: Response) => {
        try {
            const loginSettings = store.getLoginSettings
                ? store.getLoginSettings()
                : { wechatQrLogin: true, qqQrLogin: false, napCatEndpoint: '', napCatSignature: '' };
            res.json({ ok: true, data: loginSettings });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/settings/login-config', (req: Request, res: Response) => {
        try {
            const body = (req.body && typeof req.body === 'object') ? req.body : {};
            const loginSettings = store.setLoginSettings
                ? store.setLoginSettings({
                    wechatQrLogin: body.wechatQrLogin,
                    qqQrLogin: body.qqQrLogin,
                    napCatEndpoint: body.napCatEndpoint,
                    napCatSignature: body.napCatSignature,
                })
                : { wechatQrLogin: true, qqQrLogin: false, napCatEndpoint: '', napCatSignature: '' };
            res.json({ ok: true, data: loginSettings });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.get('/api/settings/wx-reconnect/status', (req: Request, res: Response) => {
        try {
            const accountId = getAccId(ctx, req);
            const status = typeof ctx.provider.getWxRecoveryStatus === 'function'
                ? ctx.provider.getWxRecoveryStatus(accountId)
                : null;
            res.json({ ok: true, data: status || {
                enabled: false, bound: false, blocked: false, credentialReady: false,
                pending: false, nextRunAt: 0, attempts: 0, failures: 0, expiresAt: 0,
                lastSuccessAt: 0, provider: '', autoReconnect: false,
                delayMinutes: DEFAULT_WX_KICKOUT_RELOGIN.delayMinutes,
                dailyLimit: DEFAULT_WX_KICKOUT_RELOGIN.dailyLimit,
                validUntil: DEFAULT_WX_KICKOUT_RELOGIN.validUntil,
            } });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/settings/system-config', (req: Request, res: Response) => {
        try {
            const { serverUrl, clientVersion, wxClientVersion, platform, os, timeZone, deviceInfo } = req.body || {};
            const saved = store.setSystemConfig({ serverUrl, clientVersion, wxClientVersion, platform, os, timeZone, deviceInfo });
            updateRuntimeConfig(saved);
            if (ctx.provider && typeof ctx.provider.broadcastConfig === 'function') {
                ctx.provider.broadcastConfig('');
            }
            // Keep live sessions intact. A new login must use a fresh one-time Code.
            res.json({ ok: true, data: { saved, current: getRuntimeConfig() } });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    app.post('/api/settings/system-config/reset', (_req: Request, res: Response) => {
        try {
            const saved = getDefaultSystemConfig();
            store.setSystemConfig(saved);
            updateRuntimeConfig(saved);
            if (ctx.provider && typeof ctx.provider.broadcastConfig === 'function') {
                ctx.provider.broadcastConfig('');
            }
            // Keep live sessions intact. A new login must use a fresh one-time Code.
            res.json({ ok: true, data: { saved, current: getRuntimeConfig() } });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });
    // API: 货币流水（worker 写入磁盘，主进程直接读文件，账号未运行时也能查历史）
    app.get('/api/currency-ledger', (req: Request, res: Response) => {
        const id = getAccId(ctx, req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        try {
            const data = readLedger(id, {
                days: req.query.days,
                currency: req.query.currency,
                scope: req.query.scope ? String(req.query.scope) : '',
                limit: req.query.limit,
                before: req.query.before ? String(req.query.before) : '',
                reason: req.query.reason ? String(req.query.reason) : '',
                keyword: req.query.keyword ? String(req.query.keyword) : '',
            });
            res.json({ ok: true, data });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 货币流水导出 CSV（受 /api 统一鉴权保护；字段与页面明细一致，时间用服务端时区）
    app.get('/api/currency-ledger/export', (req: Request, res: Response) => {
        const id = getAccId(ctx, req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        try {
            const { currencyLedgerCsv } = require('../../services/ledger-export');
            // 导出不受页面单页上限约束：一次读出该时间范围内最多 MAX_EXPORT_ROWS 条（按分页循环读满）
            const allEntries: any[] = [];
            let before = '';
            let timeZone = '';
            const MAX_EXPORT_ROWS = 50000;
            const MAX_PAGES = 100;
            for (let page = 0; page < MAX_PAGES && allEntries.length < MAX_EXPORT_ROWS; page++) {
                const data = readLedger(id, {
                    days: req.query.days,
                    currency: req.query.currency,
                    scope: req.query.scope ? String(req.query.scope) : '',
                    reason: req.query.reason ? String(req.query.reason) : '',
                    keyword: req.query.keyword ? String(req.query.keyword) : '',
                    limit: 500,
                    before,
                });
                timeZone = data.timeZone || timeZone;
                allEntries.push(...data.entries);
                if (!data.hasMore || !data.nextCursor) break;
                before = data.nextCursor;
            }
            const csv = currencyLedgerCsv({ entries: allEntries, timeZone }, { timeZone });
            const stamp = formatSystemDateTime24().replace(/[-: ]/g, '').slice(0, 12);
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="currency-ledger-${accountKey(id)}-${stamp}.csv"`);
            res.send(csv);
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 农作物流水 / 牧场流水（同一套查询参数，scene 决定读哪个账本）
    app.get('/api/operation-ledger', (req: Request, res: Response) => {
        const id = getAccId(ctx, req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        const scene = String(req.query.scene || 'farm');
        if (scene !== 'farm' && scene !== 'ranch' && scene !== 'restaurant') {
            return res.status(400).json({ ok: false, error: 'scene 只能是 farm、ranch 或 restaurant' });
        }
        try {
            const query = {
                days: req.query.days,
                op: req.query.op ? String(req.query.op) : '',
                limit: req.query.limit,
                before: req.query.before ? String(req.query.before) : '',
            };
            const data = scene === 'restaurant' ? readRestaurantLedger(id, query) : scene === 'ranch' ? readRanchLedger(id, query) : readFarmLedger(id, query);
            res.json({ ok: true, data });
        } catch (e: any) {
            handleApiError(res, e);
        }
    });

    // API: 农作物流水 / 牧场流水导出 CSV（受 /api 统一鉴权保护；scene 决定读哪个账本）
    app.get('/api/operation-ledger/export', (req: Request, res: Response) => {
        const id = getAccId(ctx, req);
        if (!id) return res.status(400).json({ ok: false, error: 'Missing x-account-id' });
        const scene = String(req.query.scene || 'farm');
        if (scene !== 'farm' && scene !== 'ranch' && scene !== 'restaurant') {
            return res.status(400).json({ ok: false, error: 'scene 只能是 farm、ranch 或 restaurant' });
        }
        try {
            const { operationLedgerCsv } = require('../../services/ledger-export');
            const allEntries: any[] = [];
            let before = '';
            const MAX_EXPORT_ROWS = 50000;
            const MAX_PAGES = 100;
            for (let page = 0; page < MAX_PAGES && allEntries.length < MAX_EXPORT_ROWS; page++) {
                const data = scene === 'restaurant'
                    ? readRestaurantLedger(id, { days: req.query.days, op: req.query.op ? String(req.query.op) : '', limit: 500, before })
                    : scene === 'ranch'
                        ? readRanchLedger(id, { days: req.query.days, op: req.query.op ? String(req.query.op) : '', limit: 500, before })
                        : readFarmLedger(id, { days: req.query.days, op: req.query.op ? String(req.query.op) : '', limit: 500, before });
                allEntries.push(...data.entries);
                if (!data.hasMore || !data.nextCursor) break;
                before = data.nextCursor;
            }
            const csv = operationLedgerCsv({ entries: allEntries }, { type: scene });
            const stamp = formatSystemDateTime24().replace(/[-: ]/g, '').slice(0, 12);
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename="${scene}-ledger-${accountKey(id)}-${stamp}.csv"`);
            res.send(csv);
        } catch (e: any) {
            handleApiError(res, e);
        }
    });
}

module.exports = { mountAccountRoutes };
