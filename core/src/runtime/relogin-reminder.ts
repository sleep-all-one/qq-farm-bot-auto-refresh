import type { PushNotification } from '../config/notification-types';
import { normalizeNotificationTypes } from '../config/notification-types';
import { readPushChannels } from '../config/push-channels';
const { sendPushChannels } = require('../services/push');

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
            const targets = readPushChannels(cfg || {}).filter(entry => entry.enabled);
            const smtpChannel = resolveSmtpChannel(cfg);
            if (smtpChannel?.ok === false) log('错误', smtpChannel.reason);
            if (!targets.length && !smtpChannel?.ok) {
                if (!smtpChannel) log('错误', '未启用已配置的推送渠道');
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
