import type { GlobalConfig, LoginSettings, OfflineReminder, SystemConfig, UIConfig } from '../../types/config';
import type { NotificationTypes } from '../../config/notification-types';
import {
    isPushChannelConfigured, isStaleChannelList, PUSHOO_CHANNELS,
    readPushChannels, singlePushChannel,
} from '../../config/push-channels';
export {};

const { DEFAULT_CLIENT_VERSION, DEFAULT_WX_CLIENT_VERSION, DEFAULT_TIME_ZONE, normalizeTimeZone, resolveClientVersionUpdatedAt } = require('../../config/config');
const { normalizeWxKickoutRelogin } = require('../../services/wx-login/reconnect-config');
const { normalizeNotificationSettings, resolveNotificationTypes } = require('../../config/notification-types');
const { normalizePushFormat, normalizePushParams } = require('../../config/push-channels');

const sharedState = require('./shared-state');

const {
    DEFAULT_OFFLINE_REMINDER,
    DEFAULT_LOGIN_SETTINGS,
    globalConfig,
    normalizeAccountConfig,
    cloneAccountConfig,
    DEFAULT_ACCOUNT_CONFIG,
} = sharedState;

function normalizeOfflineReminder(input: unknown): OfflineReminder {
    const src: Record<string, any> = (input && typeof input === 'object') ? input as Record<string, any> : {};
    const notificationTypes: NotificationTypes = resolveNotificationTypes(
        src.notificationTypes,
        src.notificationTypes && typeof src.notificationTypes === 'object'
            ? {}
            : {
                mysteryArrival: hasLegacyNotificationFlag('mystery_shop_arrival_notify'),
                mysteryPurchase: hasLegacyNotificationFlag('mystery_shop_purchase_notify'),
                rareShopPurchase: hasLegacyNotificationFlag('rare_shop_purchase_notify'),
            },
    );
    const notificationSettings = normalizeNotificationSettings(src.notificationSettings);
    let offlineDeleteSec = Number.parseInt(src.offlineDeleteSec, 10);
    if (!Number.isFinite(offlineDeleteSec) || offlineDeleteSec < 0) {
        offlineDeleteSec = DEFAULT_OFFLINE_REMINDER.offlineDeleteSec;
    }
    const channels = readPushChannels(src);
    const primary = channels.find(entry => entry.enabled);
    const srcChannel = String(src.channel ?? '').trim().toLowerCase();
    // smtp 字段在配置顶层，channel 必须原样持久化；其余渠道以首个启用渠道为准，
    // 无启用渠道时保留已登记的渠道名（含青龙渠道）作为草稿选择，不回退 webhook。
    const channel = srcChannel === 'smtp'
        ? 'smtp'
        : (primary?.channel ?? (PUSHOO_CHANNELS.has(srcChannel) ? srcChannel : DEFAULT_OFFLINE_REMINDER.channel));
    // 上游推送格式按顶层/主渠道归一（该渠道不支持的格式回退纯文本）；
    // 多渠道并行发送时再按各渠道支持情况逐个归一，不支持的渠道只发纯文本。
    const pushFormat = normalizePushFormat(channel, src.pushFormat);
    const title = (src.title !== undefined && src.title !== null)
        ? String(src.title).trim()
        : DEFAULT_OFFLINE_REMINDER.title;
    const msg = (src.msg !== undefined && src.msg !== null)
        ? String(src.msg).trim()
        : DEFAULT_OFFLINE_REMINDER.msg;
    const rawReloginUrlMode = (src.reloginUrlMode !== undefined && src.reloginUrlMode !== null)
        ? String(src.reloginUrlMode).trim().toLowerCase()
        : DEFAULT_OFFLINE_REMINDER.reloginUrlMode;
    const reloginUrlMode = ['none', 'qq_link', 'qr_link'].includes(rawReloginUrlMode)
        ? rawReloginUrlMode
        : DEFAULT_OFFLINE_REMINDER.reloginUrlMode;
    const smtpHost = (src.smtpHost !== undefined && src.smtpHost !== null)
        ? String(src.smtpHost).trim()
        : DEFAULT_OFFLINE_REMINDER.smtpHost;
    let smtpPort = Number.parseInt(src.smtpPort, 10);
    if (!Number.isFinite(smtpPort) || smtpPort <= 0 || smtpPort > 65535) {
        smtpPort = DEFAULT_OFFLINE_REMINDER.smtpPort;
    }
    const smtpUser = (src.smtpUser !== undefined && src.smtpUser !== null)
        ? String(src.smtpUser).trim()
        : DEFAULT_OFFLINE_REMINDER.smtpUser;
    const smtpPass = (src.smtpPass !== undefined && src.smtpPass !== null)
        ? String(src.smtpPass).trim()
        : DEFAULT_OFFLINE_REMINDER.smtpPass;
    const senderName = (src.senderName !== undefined && src.senderName !== null)
        ? String(src.senderName).trim()
        : DEFAULT_OFFLINE_REMINDER.senderName;
    const recipientEmail = (src.recipientEmail !== undefined && src.recipientEmail !== null)
        ? String(src.recipientEmail).trim()
        : DEFAULT_OFFLINE_REMINDER.recipientEmail;
    const emailContent = (src.emailContent !== undefined && src.emailContent !== null)
        ? String(src.emailContent).trim()
        : DEFAULT_OFFLINE_REMINDER.emailContent;
    const params = normalizePushParams(src.params);
    return {
        // 上游：notificationTypes 经 resolveNotificationTypes 归一（无此字段时按账号旧开关迁移），
        // notificationSettings 为运行日报/活动下线提醒设置；本地多渠道 channels[] 一并保留。
        notificationTypes,
        notificationSettings,
        channels,
        channel,
        pushFormat,
        // 青龙渠道的 params 随条目存放在 channels[]，顶层 params 镜像首个启用渠道，
        // 供单渠道表单与旧的单渠道发送路径读取；无可镜像时保留顶层已存 params。
        params: primary && Object.keys(primary.params).length ? primary.params : params,
        endpoint: primary?.endpoint ?? String(src.endpoint ?? '').trim(),
        token: primary?.token ?? String(src.token ?? '').trim(),
        secret: primary?.secret ?? String(src.secret ?? '').trim(),
        title,
        msg,
        reloginUrlMode,
        offlineDeleteSec,
        smtpHost,
        smtpPort,
        smtpUser,
        smtpPass,
        senderName,
        recipientEmail,
        emailContent,
    };
}

function hasLegacyNotificationFlag(field: string): boolean {
    const configs = Object.values(globalConfig.accountConfigs || {});
    const fallback = globalConfig.defaultAccountConfig;
    return [...configs, fallback].some((cfg: any) => cfg?.automation?.[field] === true);
}

function saveGlobalConfig(changes: Partial<GlobalConfig> = {}): void {
    const next = { ...globalConfig, ...changes };
    const fallback = normalizeAccountConfig(next.defaultAccountConfig, DEFAULT_ACCOUNT_CONFIG);
    next.defaultAccountConfig = cloneAccountConfig(fallback);
    // Publish memory only after persistence succeeds. Account documents have their
    // own write path, so a global setting never scans or serializes all accounts.
    sharedState.configStorage.saveGlobal(next);
    Object.assign(globalConfig, next);
    sharedState.accountFallbackConfig = fallback;
}

function getUI(): UIConfig {
    return { ...globalConfig.ui };
}

function setUITheme(theme: unknown): UIConfig {
    const t = String(theme || '').toLowerCase();
    const next: UIConfig['theme'] = (t === 'light') ? 'light' : 'dark';
    saveGlobalConfig({ ui: { ...globalConfig.ui, theme: next } });
    return getUI();
}

function getOfflineReminder(): OfflineReminder {
    return normalizeOfflineReminder(globalConfig.offlineReminder);
}

function normalizeLoginSettings(input: unknown): LoginSettings {
    const src: Record<string, any> = (input && typeof input === 'object') ? input as Record<string, any> : {};
    return {
        wechatQrLogin: typeof src.wechatQrLogin === 'boolean' ? src.wechatQrLogin : DEFAULT_LOGIN_SETTINGS.wechatQrLogin,
        qqQrLogin: typeof src.qqQrLogin === 'boolean' ? src.qqQrLogin : DEFAULT_LOGIN_SETTINGS.qqQrLogin,
        napCatEndpoint: typeof src.napCatEndpoint === 'string' ? src.napCatEndpoint.trim() : DEFAULT_LOGIN_SETTINGS.napCatEndpoint,
        napCatSignature: typeof src.napCatSignature === 'string' ? src.napCatSignature.trim() : DEFAULT_LOGIN_SETTINGS.napCatSignature,
        wxKickoutRelogin: normalizeWxKickoutRelogin(src.wxKickoutRelogin),
    };
}

function getLoginSettings(): LoginSettings {
    return normalizeLoginSettings(globalConfig.loginSettings);
}

function setLoginSettings(cfg: Partial<LoginSettings> | undefined): LoginSettings {
    const current = getLoginSettings();
    const merged: Record<string, any> = { ...current };
    for (const [key, value] of Object.entries(cfg || {})) {
        if (value !== undefined) merged[key] = value;
    }
    if (cfg?.wxKickoutRelogin && typeof cfg.wxKickoutRelogin === 'object') {
        merged.wxKickoutRelogin = { ...current.wxKickoutRelogin, ...cfg.wxKickoutRelogin };
    }
    const next = normalizeLoginSettings(merged);
    if (next.qqQrLogin && (!next.napCatEndpoint || !next.napCatSignature)) {
        throw new Error('开启 QQ 扫码登录前，请配置 NapCat 接口地址和接口签名');
    }
    saveGlobalConfig({ loginSettings: next });
    return getLoginSettings();
}

function setOfflineReminder(cfg: Partial<Omit<OfflineReminder, 'notificationTypes' | 'notificationSettings'>> & {
    notificationTypes?: Partial<OfflineReminder['notificationTypes']>;
    notificationSettings?: Partial<OfflineReminder['notificationSettings']>;
    enabled?: boolean;
} = {}): OfflineReminder {
    const current = getOfflineReminder();
    // 单渠道表单回传的过期 channels[] 不能盖掉刚编辑的 channel/params。
    const channelsProvided = cfg.channels && !isStaleChannelList(cfg as Record<string, any>)
        ? cfg.channels
        : undefined;
    let channels = channelsProvided ?? current.channels;
    if (!channelsProvided && cfg.enabled !== undefined) {
        const selected = singlePushChannel(current, cfg);
        const byName = new Map(current.channels.map(entry => [entry.channel, entry]));
        // ntfy/qywxam 等渠道可以只有 params，启停时不能把条目误删。
        if (selected.endpoint || selected.token || selected.secret || Object.keys(selected.params).length) {
            byName.set(selected.channel, selected);
        } else {
            byName.delete(selected.channel);
        }
        channels = [...byName.values()];
    } else if (!channelsProvided && ['channel', 'endpoint', 'token', 'secret', 'params'].some(key => Object.hasOwn(cfg, key))) {
        const selected = singlePushChannel(current, cfg);
        // 单渠道表单只替换原先选中的渠道，保留 App 另行启用的渠道。
        const configured = isPushChannelConfigured(selected);
        const existing = current.channels.find(entry => entry.channel === selected.channel) as
            (typeof selected | undefined);
        const changed = selected.channel !== current.channel || selected.endpoint !== current.endpoint
            || selected.token !== current.token || selected.secret !== current.secret
            || JSON.stringify(selected.params) !== JSON.stringify(existing?.params ?? {});
        if (changed) {
            channels = current.channels.filter(entry => entry.channel !== selected.channel);
            if (selected.channel !== current.channel && configured) {
                channels = channels.map(entry => entry.channel === current.channel ? { ...entry, enabled: false } : entry);
            }
            if (configured) channels.unshift(selected);
        }
    }
    const next = normalizeOfflineReminder({
        ...current, ...cfg, channels,
        // theirs：顶层 params 浅合并，单渠道表单只提交部分 params 时不丢其余参数。
        params: (cfg.params && typeof cfg.params === 'object')
            ? { ...current.params, ...cfg.params }
            : current.params,
        notificationTypes: { ...current.notificationTypes, ...cfg.notificationTypes },
        // theirs：notificationSettings 同样浅合并，通知提醒页只提交部分设置时不丢其余项。
        notificationSettings: (cfg.notificationSettings && typeof cfg.notificationSettings === 'object')
            ? { ...current.notificationSettings, ...cfg.notificationSettings }
            : current.notificationSettings,
    });
    saveGlobalConfig({ offlineReminder: next });
    return getOfflineReminder();
}

function getSystemConfig(): SystemConfig | null {
    return globalConfig.systemConfig ? { ...globalConfig.systemConfig } : null;
}

function setSystemConfig(config: Partial<SystemConfig> | undefined): SystemConfig | null {
    if (!config || typeof config !== 'object') return null;
    const DEFAULT_DEVICE_INFO = {
        os: 'Windows',
        clientVersion: DEFAULT_CLIENT_VERSION,
        sysSoftware: 'Windows',
        network: 'wifi',
        memory: '16384',
        deviceId: 'DESKTOP-PC<WPC>',
        userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 MicroMessenger/7.0.20.1781(0x6700143B) NetType/WIFI MiniProgramEnv/Windows WindowsWechat/WMPF WindowsWechat(0x63090a13)',
    };
    const current = globalConfig.systemConfig;
    const srcDevice = {
        ...(current?.deviceInfo || {}),
        ...((config.deviceInfo && typeof config.deviceInfo === 'object') ? config.deviceInfo : {}),
    };
    const topVersion = String(config.clientVersion || '').trim();
    const deviceVersion = String(config.deviceInfo?.clientVersion || '').trim();
    const currentVersion = String(current?.clientVersion || DEFAULT_DEVICE_INFO.clientVersion).trim();
    // 旧版前端会同时提交顶层 clientVersion 和整份 deviceInfo（其中带的
    // clientVersion 是加载时的旧值）。优先采用相对当前值发生变化的那个，
    // 编辑客户端版本时才能落盘，而不是被旧设备快照覆盖回旧版本。
    const requestedVersion = topVersion && topVersion !== currentVersion
        ? topVersion
        : deviceVersion && deviceVersion !== currentVersion
            ? deviceVersion
            : topVersion || deviceVersion || current?.clientVersion;
    const clientVersion = requestedVersion || DEFAULT_DEVICE_INFO.clientVersion;
    const currentUpdatedAt = Number(globalConfig.systemConfig?.clientVersionUpdatedAt);
    const clientVersionUpdatedAt = resolveClientVersionUpdatedAt(
        clientVersion,
        currentVersion,
        currentUpdatedAt,
        config.clientVersionUpdatedAt,
    );
    // Older API clients may omit the new field; never copy the QQ version into it.
    const currentWxVersion = globalConfig.systemConfig?.wxClientVersion || DEFAULT_WX_CLIENT_VERSION;
    const wxClientVersion = config.wxClientVersion === undefined
        ? currentWxVersion : (String(config.wxClientVersion || '').trim() || DEFAULT_WX_CLIENT_VERSION);
    const wxClientVersionUpdatedAt = resolveClientVersionUpdatedAt(
        wxClientVersion, currentWxVersion, globalConfig.systemConfig?.wxClientVersionUpdatedAt,
        config.wxClientVersionUpdatedAt, Date.now(), 'wx',
    );
    const deviceInfo = {
        os: String((srcDevice as any).os || DEFAULT_DEVICE_INFO.os).trim(),
        clientVersion,
        sysSoftware: String((srcDevice as any).sysSoftware || DEFAULT_DEVICE_INFO.sysSoftware).trim(),
        network: String((srcDevice as any).network || DEFAULT_DEVICE_INFO.network).trim(),
        memory: String((srcDevice as any).memory || DEFAULT_DEVICE_INFO.memory).trim(),
        deviceId: String((srcDevice as any).deviceId || DEFAULT_DEVICE_INFO.deviceId).trim(),
        userAgent: String((srcDevice as any).userAgent || DEFAULT_DEVICE_INFO.userAgent).trim(),
    };
    const next: SystemConfig = {
        serverUrl: String(config.serverUrl ?? current?.serverUrl ?? '').trim(),
        clientVersion: deviceInfo.clientVersion,
        clientVersionUpdatedAt,
        wxClientVersion,
        wxClientVersionUpdatedAt,
        platform: String(config.platform || current?.platform || 'qq').trim(),
        os: deviceInfo.os,
        timeZone: normalizeTimeZone(config.timeZone || current?.timeZone || DEFAULT_TIME_ZONE),
        deviceInfo,
    };
    saveGlobalConfig({ systemConfig: next });
    return { ...globalConfig.systemConfig };
}

// Initialize on load
const { loadGlobalConfig } = sharedState;
loadGlobalConfig();
// Apply offlineReminder normalization after load
globalConfig.offlineReminder = normalizeOfflineReminder(globalConfig.offlineReminder);
globalConfig.loginSettings = normalizeLoginSettings(globalConfig.loginSettings);
if (sharedState.systemConfigMigrated && !process.env.FARM_ACCOUNT_ID) {
    saveGlobalConfig();
    sharedState.systemConfigMigrated = false;
}

module.exports = {
    saveGlobalConfig,
    getUI,
    setUITheme,
    getLoginSettings,
    setLoginSettings,
    getOfflineReminder,
    setOfflineReminder,
    normalizeOfflineReminder,
    getSystemConfig,
    setSystemConfig,
};
