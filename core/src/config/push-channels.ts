import type { OfflineReminder, OfflineReminderChannel } from '../types/config';

/**
 * 推送渠道集合与配置归一化（ours 多渠道 + theirs 青龙渠道并集）。
 * - ours：channels[] 多渠道并行、旧单渠道配置迁移、钉钉 token 拼 Webhook。
 * - theirs：青龙新增渠道（gotify/ntfy/.../meowpush）及其 params 扩展参数校验、
 *   smtp 邮件渠道登记，以及推送正文格式（纯文本/Markdown/HTML/卡片）与各渠道支持表。
 * 格式是全局一份（OfflineReminder.pushFormat），多渠道发送时按各渠道支持情况逐个归一。
 * smtp 的字段（smtpHost/smtpUser/...）在配置顶层而非 channels[] 里，
 * 因此 readPushChannels 不把 smtp 放进多渠道列表，发送方按 cfg.channel==='smtp' 单独处理。
 */
export const PUSH_CHANNEL_NONE = 'none';

export const PUSHOO_CHANNELS = new Set([
    'smtp', 'webhook', 'qmsg', 'serverchan', 'pushplus', 'pushplushxtrip',
    'dingtalk', 'wecom', 'bark', 'gocqhttp', 'onebot', 'atri',
    'pushdeer', 'igot', 'telegram', 'feishu', 'ifttt', 'wecombot',
    'discord', 'wxpusher', 'meow',
    'gotify', 'ntfy', 'pushme', 'wxpusherspt', 'wpush', 'opush', 'openilink',
    'synologychat', 'weplusbot', 'aibotk', 'chronocat', 'qywxam', 'meowpush',
]);

/** 多渠道条目：比 OfflineReminderChannel 多带青龙渠道的 params 扩展参数。 */
export type PushChannelEntry = OfflineReminderChannel & { params: Record<string, string> };

/** 推送正文格式：默认纯文本，Markdown/HTML 失败可降级回纯文本。 */
export type PushMessageFormat = 'text' | 'markdown' | 'html' | 'card';

export const DEFAULT_PUSH_FORMAT: PushMessageFormat = 'text';

/** 各渠道原生支持的正文格式；未登记的渠道一律只发纯文本。 */
export const PUSH_CHANNEL_FORMATS: Record<string, PushMessageFormat[]> = {
    smtp: ['text', 'html'],
    webhook: ['text', 'markdown', 'html'],
    qmsg: ['text'],
    serverchan: ['text', 'markdown'],
    pushplus: ['text', 'markdown', 'html'],
    pushplushxtrip: ['text', 'html'],
    dingtalk: ['text', 'markdown', 'card'],
    // 企业微信模板卡片强制要求带跳转 URL，这里按“不主动放链接”的要求不开放卡片。
    wecom: ['text', 'markdown'],
    bark: ['text', 'markdown'],
    gocqhttp: ['text'],
    onebot: ['text'],
    atri: ['text'],
    pushdeer: ['text', 'markdown'],
    igot: ['text'],
    telegram: ['text', 'markdown', 'html'],
    feishu: ['text', 'card'],
    ifttt: ['text'],
    wecombot: ['text', 'markdown'],
    discord: ['text', 'markdown', 'card'],
    wxpusher: ['text', 'markdown', 'html'],
    meow: ['text', 'html'],
    gotify: ['text', 'markdown'],
    ntfy: ['text', 'markdown'],
    pushme: ['text', 'markdown', 'html'],
    wxpusherspt: ['text', 'markdown', 'html'],
    wpush: ['text', 'markdown', 'html'],
    opush: ['text', 'markdown'],
    openilink: ['text'],
    synologychat: ['text', 'markdown'],
    weplusbot: ['text', 'html'],
    aibotk: ['text'],
    chronocat: ['text', 'markdown'],
    qywxam: ['text', 'markdown'],
    meowpush: ['text'],
};

const PUSH_MESSAGE_FORMATS = new Set<PushMessageFormat>(['text', 'markdown', 'html', 'card']);

export function getPushChannelFormats(channel: unknown): PushMessageFormat[] {
    const key = String(channel || '').trim().toLowerCase();
    const formats = PUSH_CHANNEL_FORMATS[key];
    return formats ? [...formats] : [DEFAULT_PUSH_FORMAT];
}

export function normalizePushFormat(channel: unknown, value: unknown): PushMessageFormat {
    const formats = getPushChannelFormats(channel);
    const normalized = String(value ?? '').trim().toLowerCase() as PushMessageFormat;
    return formats.includes(normalized) ? normalized : DEFAULT_PUSH_FORMAT;
}

export function isPushMessageFormat(value: unknown): value is PushMessageFormat {
    return typeof value === 'string' && PUSH_MESSAGE_FORMATS.has(value as PushMessageFormat);
}

export function normalizePushParams(input: unknown): Record<string, string> {
    const src: Record<string, any> = (input && typeof input === 'object' && !Array.isArray(input)) ? input as Record<string, any> : {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(src)) {
        if (value === undefined || value === null) continue;
        const text = String(value).trim();
        if (text) out[key] = text;
    }
    return out;
}

/** 判断推送渠道是否未配置（显式选择 none 或所有渠道凭据/目标字段均为空）。 */
export function isPushChannelUnconfigured(payload: Record<string, any> = {}): boolean {
    const channel = String(payload?.channel || '').trim().toLowerCase();
    if (!channel || channel === PUSH_CHANNEL_NONE) return true;
    const endpoint = String(payload?.endpoint || '').trim();
    const token = String(payload?.token || '').trim();
    const secret = String(payload?.secret || '').trim();
    const smtpHost = String(payload?.smtpHost || '').trim();
    const smtpUser = String(payload?.smtpUser || '').trim();
    const smtpPass = String(payload?.smtpPass || '').trim();
    const recipientEmail = String(payload?.recipientEmail || '').trim();
    const params = normalizePushParams(payload?.params);
    return !endpoint && !token && !secret && !smtpHost && !smtpUser && !smtpPass && !recipientEmail && Object.keys(params).length === 0;
}

/** 返回不完整原因；空串表示配置完整。旧的单渠道字段和新渠道的 params 字段都在这校验。 */
export function validatePushChannelConfig(payload: Record<string, any> = {}): string {
    const channel = String(payload.channel || '').trim().toLowerCase();
    const endpoint = String(payload.endpoint || '').trim();
    const token = String(payload.token || '').trim();
    const smtpHost = String(payload.smtpHost || '').trim();
    const smtpUser = String(payload.smtpUser || '').trim();
    const smtpPass = String(payload.smtpPass || '').trim();
    const recipientEmail = String(payload.recipientEmail || '').trim();
    const params = normalizePushParams(payload.params);
    if (!channel) return '推送渠道不能为空';
    if (channel === PUSH_CHANNEL_NONE) return '当前未启用推送渠道';
    if (channel === 'smtp') {
        if (!smtpHost || !smtpUser || !smtpPass || !recipientEmail) {
            return 'SMTP 邮件需要填写服务器地址、邮箱账号、授权码和收件人邮箱';
        }
        return '';
    }
    if (channel === 'webhook') return endpoint ? '' : 'Webhook 渠道需要填写接口地址';
    if (channel === 'dingtalk') return (endpoint || token) ? '' : '钉钉渠道需要填写 Webhook 地址';
    switch (channel) {
        case 'gotify':
            return endpoint && token ? '' : 'Gotify 需要填写服务器地址和 Token';
        case 'ntfy':
            return params.topic ? '' : 'Ntfy 需要填写 Topic';
        case 'pushme':
            return token ? '' : 'PushMe 需要填写 Push Key';
        case 'wxpusherspt':
            return token ? '' : 'WxPusher 极简推送需要填写 SPT';
        case 'wpush':
            return token ? '' : 'WPush 需要填写 API Key';
        case 'opush':
            return token ? '' : 'Opush 需要填写推送 Key';
        case 'openilink':
            return token ? '' : 'OpeniLink 需要填写 App Token';
        case 'synologychat':
            return endpoint ? '' : 'Synology Chat 需要填写 Webhook 地址';
        case 'weplusbot':
            return token ? '' : '微加机器人需要填写用户令牌';
        case 'aibotk':
            return token && params.type && params.name ? '' : '智能微秘书需要填写 ApiKey、发送目标和名称';
        case 'chronocat':
            return endpoint && token && params.qq ? '' : 'Chronocat 需要填写地址、Token 和 QQ 目标';
        case 'qywxam':
            return params.corpId && params.corpSecret && params.touser && params.agentId
                ? '' : '企业微信应用消息需要填写 CorpID、CorpSecret、成员 ID 和 AgentID';
        case 'meowpush':
            if (!token) return '喵Push 需要填写推送密钥';
            if (!token.startsWith('mp')) return '喵Push 推送密钥需以 mp 开头';
            return '';
        default:
            return token ? '' : '当前推送渠道需要填写 Token';
    }
}

export function normalizePushChannel(
    input: Partial<OfflineReminderChannel> & { params?: unknown },
): PushChannelEntry {
    const channel = String(input.channel ?? '').trim().toLowerCase();
    let endpoint = String(input.endpoint ?? '').trim();
    let token = String(input.token ?? '').trim();
    const secret = String(input.secret ?? '').trim();
    if (channel === 'dingtalk' && token) {
        endpoint ||= /^https?:\/\//i.test(token) ? token : `https://oapi.dingtalk.com/robot/send?access_token=${encodeURIComponent(token)}`;
        token = '';
    }
    return {
        channel, endpoint, token, secret,
        params: normalizePushParams(input.params),
        enabled: input.enabled === true,
    };
}

export function isPushChannelConfigured(entry: Partial<OfflineReminderChannel> & { params?: unknown }): boolean {
    // 与 theirs 的 validatePushChannelConfig 共用一套完整性标准，
    // 这样青龙渠道（ntfy 的 topic、qywxam 的 params 等）也能被正确判定；
    // smtp 条目没有顶层邮件字段，恒为未配置，不会混进多渠道发送。
    return validatePushChannelConfig(entry as Record<string, any>) === '';
}

export function readPushChannels(config: Partial<OfflineReminder>): PushChannelEntry[] {
    // 早期配置把渠道名存放在 endpoint，钉钉则可能只保存了 access token。
    const oldName = String(config.endpoint ?? '').trim().toLowerCase();
    const namedEndpoint = !config.channel && PUSHOO_CHANNELS.has(oldName);
    const entries = Array.isArray(config.channels) ? config.channels : [{
        ...config, channel: config.channel || (namedEndpoint ? oldName : 'webhook'),
        endpoint: namedEndpoint ? '' : config.endpoint, enabled: true,
    }];
    const channels = new Map<string, PushChannelEntry>();
    for (const raw of entries) {
        if (!raw || typeof raw !== 'object') continue;
        const entry = normalizePushChannel(raw as Partial<OfflineReminderChannel> & { params?: unknown });
        // smtp 走顶层字段单独发送，不进 channels[]（见文件头说明）。
        if (entry.channel === 'smtp' || !PUSHOO_CHANNELS.has(entry.channel)) continue;
        // ntfy/qywxam 等渠道可以只有 params、没有 endpoint/token，不能按旧标准丢弃。
        if (!(entry.endpoint || entry.token || entry.secret || Object.keys(entry.params).length)) continue;
        entry.enabled &&= isPushChannelConfigured(entry);
        channels.set(entry.channel, entry);
    }
    return [...channels.values()];
}

export function singlePushChannel(
    saved: OfflineReminder,
    update: Partial<OfflineReminderChannel> & { params?: unknown; enabled?: boolean },
): PushChannelEntry {
    const channel = String(update.channel ?? saved.channel).trim().toLowerCase();
    const existing = saved.channels.find(entry => entry.channel === channel) as PushChannelEntry | undefined;
    // update 带 params 时以它为准（单渠道表单提交的是完整 params），不带则保留已存条目的。
    return normalizePushChannel({ ...existing, ...update, channel, enabled: update.enabled ?? true });
}

/**
 * Web 单渠道表单会把后端返回的 channels[] 原样回传，编辑 channel/params 后列表即过期；
 * 此时应以单渠道字段为准。App 的多渠道保存只传 channels[]（或顶层字段与条目一致），不受影响。
 * smtp 与多渠道并行发送是既定语义，不在此判定内。
 */
export function isStaleChannelList(body: Record<string, any> | null | undefined): boolean {
    if (!body || !Array.isArray(body.channels)) return false;
    const channel = String(body.channel ?? '').trim().toLowerCase();
    if (!channel || channel === 'smtp') return false;
    if (!['endpoint', 'token', 'secret', 'params'].some(key => Object.hasOwn(body, key))) return false;
    const raw = body.channels.find((entry: any) =>
        String(entry?.channel ?? '').trim().toLowerCase() === channel);
    if (!raw) return true;
    const selected = normalizePushChannel({ ...body, channel });
    const existing = normalizePushChannel(raw);
    return selected.endpoint !== existing.endpoint || selected.token !== existing.token
        || selected.secret !== existing.secret
        || JSON.stringify(selected.params) !== JSON.stringify(existing.params);
}
module.exports = {
    PUSH_CHANNEL_NONE,
    PUSHOO_CHANNELS,
    DEFAULT_PUSH_FORMAT,
    PUSH_CHANNEL_FORMATS,
    getPushChannelFormats,
    normalizePushFormat,
    isPushMessageFormat,
    normalizePushParams,
    isPushChannelUnconfigured,
    validatePushChannelConfig,
    normalizePushChannel,
    isPushChannelConfigured,
    readPushChannels,
    singlePushChannel,
    isStaleChannelList,
};
