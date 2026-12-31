import type { PushNotification } from '../config/notification-types';
import { normalizeNotificationTypes } from '../config/notification-types';
import { readPushChannels } from '../config/push-channels';
const { sendPushChannels } = require('../services/push');

const { normalizePushParams, validatePushChannelConfig } = require('../config/push-channels');

interface ReloginReminderOptions {
    store: any;
    sendPushooMessage: (payload: any) => Promise<any>;
    log: (tag: string, msg: string, extra?: any) => void;
}

interface OfflineReminderPayload {
    accountId?: string;
    accountName?: string;
    reason?: string;
    offlineMs?: number;
}

function createReloginReminderService(options: ReloginReminderOptions) {
    const { store, sendPushooMessage, log } = options;

    function getOfflineAutoDeleteMs(): number {
        const cfg = store.getOfflineReminder ? store.getOfflineReminder() : null;
        const sec = Math.max(0, Number.parseInt(cfg?.offlineDeleteSec, 10) || 0);
        return sec === 0 ? Infinity : sec * 1000;
    }

    // SMTP 是上游新增的单渠道邮件推送，字段在配置顶层而非 channels[] 里；
    // channel=smtp 时把它作为一个额外目标，与 ours 的多渠道并行发送。
    function resolveSmtpChannel(cfg: any): { ok: true; smtp: any } | { ok: false; reason: string } | null {
        if (String(cfg?.channel || '').trim().toLowerCase() !== 'smtp') return null;
        const smtp = {
            channel: 'smtp',
            smtpHost: String(cfg.smtpHost || '').trim(),
            smtpPort: Number.parseInt(cfg.smtpPort, 10) || 465,
            smtpUser: String(cfg.smtpUser || '').trim(),
            smtpPass: String(cfg.smtpPass || '').trim(),
            senderName: String(cfg.senderName || '').trim(),
            recipientEmail: String(cfg.recipientEmail || '').trim(),
        };
        if (!smtp.smtpHost || !smtp.smtpUser || !smtp.smtpPass || !smtp.recipientEmail) {
            return { ok: false, reason: 'SMTP 邮件配置不完整' };
        }
        return { ok: true, smtp };
    }

    // 青龙新增渠道（Gotify/Ntfy/aibotk 等）的单渠道配置在顶层 channel/params 里，
    // channels[] 条目不带 params。顶层渠道未被多渠道目标覆盖、或带 params 会被
    // sendPushChannels 丢弃时，用这里解析出的完整配置（含 params）单独发送；
    // 无顶层渠道或 channel=smtp（已由 resolveSmtpChannel 处理）时返回 null。
    function resolvePushChannel(cfg: any): {
        ok: true;
        channel: string;
        endpoint: string;
        token: string;
        secret: string;
        smtpHost: string;
        smtpPort: number;
        smtpUser: string;
        smtpPass: string;
        senderName: string;
        recipientEmail: string;
        params: Record<string, string>;
    } | { ok: false; channel: string; reason: string } | null {
        if (!cfg) return null;

        const channel = String(cfg.channel || '').trim().toLowerCase();
        if (!channel || channel === 'smtp') return null;
        const endpoint = String(cfg.endpoint || '').trim();
        const token = String(cfg.token || '').trim();
        const secret = String(cfg.secret || '').trim();
        const smtpHost = String(cfg.smtpHost || '').trim();
        const smtpPort = Number.parseInt(cfg.smtpPort, 10) || 465;
        const smtpUser = String(cfg.smtpUser || '').trim();
        const smtpPass = String(cfg.smtpPass || '').trim();
        const senderName = String(cfg.senderName || '').trim();
        const recipientEmail = String(cfg.recipientEmail || '').trim();
        const params = normalizePushParams(cfg.params);
        const validationError = validatePushChannelConfig({
            ...cfg,
            channel,
            endpoint,
            token,
            params,
            smtpHost,
            smtpUser,
            smtpPass,
            recipientEmail,
        });
        if (validationError) return { ok: false, channel, reason: validationError };
        return { ok: true, channel, endpoint, token, secret, smtpHost, smtpPort, smtpUser, smtpPass, senderName, recipientEmail, params };
    }

    async function sendConfiguredPush(payload: { candidates?: PushNotification[]; title?: string; content?: string; accountId?: string; accountName?: string; logLabel?: string } = {}): Promise<void> {
        const cfg = store.getOfflineReminder ? store.getOfflineReminder() : null;
        const enabled = normalizeNotificationTypes(cfg?.notificationTypes);
        // 同一轮仅发送第一条允许的提醒，优先保留原有的合并购买消息。
        const notification = payload.candidates ? payload.candidates.find(item => item && enabled[item.type] === true) : payload;
        if (!notification) return;
        const accountId = String(payload.accountId || '').trim();
        const accountName = String(payload.accountName || '').trim();
        const baseTitle = String(notification.title || '').trim();
        const content = String(notification.content || '').trim();
        const title = accountName ? `${baseTitle} ${accountName}` : baseTitle;
        const logLabel = String(payload.logLabel || '事件提醒').trim() || '事件提醒';
        try {
            const enabledTargets = readPushChannels(cfg || {}).filter(entry => entry.enabled);
            const smtpChannel = resolveSmtpChannel(cfg);
            if (smtpChannel?.ok === false) log('错误', smtpChannel.reason);
            const channelCfg = resolvePushChannel(cfg);
            const topLevelInTargets = !!(channelCfg && enabledTargets.some(entry => entry.channel === channelCfg.channel));
            // 顶层渠道已被多渠道目标覆盖且不带 params 时不重复发送（顶层只是主渠道镜像）；
            // 未覆盖（青龙新渠道被 readPushChannels 过滤）或带 params 时单独发送完整配置，
            // 并从多渠道目标中剔除同名条目，避免同一渠道发两遍、或 params 被丢弃。
            const useTopLevel = !!(channelCfg?.ok
                && (!topLevelInTargets || Object.keys(channelCfg.params).length > 0));
            const targets = useTopLevel && channelCfg?.ok
                ? enabledTargets.filter(entry => entry.channel !== channelCfg.channel)
                : enabledTargets;
            if (channelCfg?.ok === false && !topLevelInTargets) log('错误', channelCfg.reason);
            if (!targets.length && !smtpChannel?.ok && !useTopLevel) {
                if (!cfg) log('错误', '未找到下线提醒配置');
                else if (!smtpChannel && channelCfg?.ok !== false) log('错误', '未启用已配置的推送渠道');
                return;
            }
            if (!title || !content) {
                log('错误', '推送标题或内容为空');
                return;
            }
            const results: any[] = targets.length
                ? await sendPushChannels(targets, { title, content }, sendPushooMessage)
                : [];
            if (smtpChannel?.ok) {
                try {
                    const result = await sendPushooMessage({ ...smtpChannel.smtp, title, content });
                    results.push({ channel: 'smtp', ok: !!result?.ok, msg: result?.msg || 'unknown' });
                } catch (e: any) {
                    results.push({ channel: 'smtp', ok: false, msg: e?.message || String(e) });
                }
            }
            if (useTopLevel && channelCfg?.ok) {
                try {
                    const result = await sendPushooMessage({
                        channel: channelCfg.channel,
                        endpoint: channelCfg.endpoint,
                        token: channelCfg.token,
                        secret: channelCfg.secret,
                        smtpHost: channelCfg.smtpHost,
                        smtpPort: channelCfg.smtpPort,
                        smtpUser: channelCfg.smtpUser,
                        smtpPass: channelCfg.smtpPass,
                        senderName: channelCfg.senderName,
                        recipientEmail: channelCfg.recipientEmail,
                        params: channelCfg.params,
                        title,
                        content,
                    });
                    results.push({ channel: channelCfg.channel, ok: !!result?.ok, msg: result?.msg || 'unknown' });
                } catch (e: any) {
                    results.push({ channel: channelCfg.channel, ok: false, msg: e?.message || String(e) });
                }
            }
            for (const result of results) {
                const suffix = results.length > 1 ? `（${result.channel}）` : '';
                if (result.ok) log('系统', `${logLabel}发送成功${suffix}: ${accountName || accountId || title}`);
                else log('错误', `${logLabel}发送失败${suffix}: ${result.msg}`);
            }
        } catch (e: any) {
            log('错误', `${logLabel}发送异常: ${e.message}`);
        }
    }

    async function triggerOfflineReminder(payload: OfflineReminderPayload = {}): Promise<void> {
        try {
            const accountId = String(payload.accountId || '').trim();
            const accountName = String(payload.accountName || '').trim();
            const reason = String(payload.reason || 'unknown');

            const cfg = store.getOfflineReminder ? store.getOfflineReminder() : null;
            if (!cfg) {
                log('错误', '未找到下线提醒配置');
                return;
            }

            if (cfg.notificationTypes?.offline === false) return;
            log('系统', `触发下线提醒: 账号=${accountName || accountId}, 原因=${reason}`, { accountId, accountName, reason });
            const baseTitle = String(cfg.title || '账号下线提醒').trim();
            const channel = String(cfg.channel || '').trim().toLowerCase();
            const content = (channel === 'smtp' && String(cfg.emailContent || '').trim())
                ? String(cfg.emailContent).trim()
                : String(cfg.msg || '账号下线').trim();
            if (!baseTitle || !content) {
                log('错误', '下线提醒配置不完整');
                return;
            }

            await sendConfiguredPush({ title: baseTitle, content, accountId, accountName, logLabel: '下线提醒' });
        } catch (e: any) {
            log('错误', `下线提醒发送异常: ${e.message}`);
        }
    }

    return { getOfflineAutoDeleteMs, triggerOfflineReminder, sendConfiguredPush };
}

module.exports = { createReloginReminderService };
