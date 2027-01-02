export {};
const { fork } = require('node:child_process');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const store = require('../models/store');
const { updateRuntimeConfig } = require('../config/config');
const { sendPushooMessage } = require('../services/push');
const { createAutoCodeRefreshService } = require('./auto-code-refresh');
const { createDataProvider } = require('./data-provider');
const { createReloginReminderService } = require('./relogin-reminder');
const { createRuntimeState } = require('./runtime-state');
const { createSceneLogStore } = require('./scene-log-store');
const { createAltStealCoordinator } = require('./alt-steal-coordinator');
const { createWorkerManager } = require('./worker-manager');
const { createWxKickoutRecoveryService } = require('./wx-kickout-recovery');
const { WxLoginService } = require('../services/wx-login/service');
const { wxCredentialStore } = require('../services/wx-login/credential-store');

const { listHostedSessions, findAccountSession } = require('../session/ipc');

const OPERATION_KEYS = ['harvest', 'farming', 'fertilize', 'plant', 'steal', 'helpFarming', 'taskClaim', 'sell', 'upgrade'];

interface RuntimeEngineOptions {
    processRef?: any;
    mainEntryPath?: string;
    workerScriptPath?: string;
    runtimeMode?: string;
    onStatusSync?: (accountId: string, status: any, accountName?: string) => void;
    onLog?: (entry: any, accountId?: string, accountName?: string) => void;
    onAccountLog?: (entry: any) => void;
    startAdminServer?: (dataProvider: any) => void;
}

function createRuntimeEngine(options: RuntimeEngineOptions = {}) {
    const processRef = options.processRef || process;
    // Detect if running from source (tsx) or compiled (node)
    const isRunningFromSource = __dirname.includes(`${path.sep}src${path.sep}`);
    const fileExt = isRunningFromSource ? '.ts' : '.js';
    const mainEntryPath = options.mainEntryPath || path.join(__dirname, `../../client${fileExt}`);
    const workerScriptPath = options.workerScriptPath || path.join(__dirname, `../core/worker${fileExt}`);
    const runtimeMode = String(options.runtimeMode || processRef.env.FARM_RUNTIME_MODE || 'thread').toLowerCase();
    const onStatusSync = typeof options.onStatusSync === 'function' ? options.onStatusSync : null;
    const onLog = typeof options.onLog === 'function' ? options.onLog : null;
    const onAccountLog = typeof options.onAccountLog === 'function' ? options.onAccountLog : null;
    const startAdminServer = typeof options.startAdminServer === 'function' ? options.startAdminServer : null;

    const runtimeState = createRuntimeState({
        store,
        operationKeys: OPERATION_KEYS,
    });
    const {
        workers,
        globalLogs: GLOBAL_LOGS,
        accountLogs: ACCOUNT_LOGS,
        runtimeEvents,
        nextConfigRevision,
        buildConfigSnapshotForAccount,
        log,
        addAccountLog,
        normalizeStatusForPanel,
        buildDefaultStatus,
        filterLogs,
    } = runtimeState;

    const sceneLogs = createSceneLogStore();

    const reloginReminder = createReloginReminderService({
        store,
        sendPushooMessage,
        log,
    });

    const {
        getOfflineAutoDeleteMs,
        triggerOfflineReminder,
        sendConfiguredPush,
    } = reloginReminder;

    const wxLogin = new WxLoginService();
    // 多渠道凭据复用上游的续期、轮换落盘与失效判断；重登排程统一由五分钟刷新器管理。
    const wxRecovery = createWxKickoutRecoveryService({
        store, credentialStore: wxCredentialStore,
        startWorker: (account: any) => startWorker(account),
        isAccountRunning: (id: string) => !!workers[id],
        allowRunningStartupRefresh: true,
        pauseKeepaliveOnStop: true,
        issueCode: (loginBuffer: string, appId: string, options: any = {}) =>
            wxLogin.issueCode({ loginBuffer, provider: options.provider } as any, appId, options),
        refreshLoginBuffer: (credential: any, options: any) => wxLogin.refreshLoginBuffer(credential, options),
        refreshOAuthToken: (credential: any, options: any) => wxLogin.refreshOAuthToken(credential, options),
        log, addAccountLog,
    });
    const autoCodeRefresh = createAutoCodeRefreshService({
        store, log, addAccountLog,
        wxLogin, credentialStore: wxCredentialStore, wxRecovery,
        resolveWorkerControls: () => ({ startWorker, stopWorker, restartWorker,
            startAccountWorker, resumeAccountWorker, stopAccountWorker,
            hasWorker: (id: string) => !!workers[id],
            isRunning: (id: string) => !!workers[id] && !workers[id].stopping && !workers[id].terminalHandled }),
    });

    const altStealCoordinator = createAltStealCoordinator({
        workers,
        getAccountConfig: (accountId: string) => store.getConfigSnapshot(accountId),
        log,
    });

    const { startWorker, stopWorker, restartWorker, callWorkerApi, startAccountWorker, resumeAccountWorker, stopAccountWorker, detachAllWorkers: detachManagedWorkers } = createWorkerManager({
        fork,
        WorkerThread: Worker,
        runtimeMode,
        processRef,
        mainEntryPath,
        workerScriptPath,
        workers,
        globalLogs: GLOBAL_LOGS,
        log,
        addAccountLog,
        normalizeStatusForPanel,
        buildConfigSnapshotForAccount,
        getOfflineAutoDeleteMs,
        triggerOfflineReminder,
        sendConfiguredPush,
        addOrUpdateAccount: store.addOrUpdateAccount,
        deleteAccount: store.deleteAccount,
        scheduleAutoRelogin: autoCodeRefresh.scheduleRelogin,
        onStatusSync: (accountId: string, status: any, accountName?: string) => {
            runtimeEvents.emit('status', { accountId, status, accountName });
            if (onStatusSync) onStatusSync(accountId, status, accountName);
        },
        onWorkerLog: (entry: any, accountId: string, accountName?: string) => {
            sceneLogs.add(entry);
            runtimeEvents.emit('worker_log', { entry, accountId, accountName });
            if (onLog) onLog(entry, accountId, accountName);
        },
        // 不接上游的终局事件重登回调：掉线/被踢统一由五分钟刷新器排程
        // （scheduleAutoRelogin），避免与上游退避重登双排。canAutoReloginAccount
        // 供 worker 心跳保活降级判断（不支持自动换码时静默探测不判死）。
        canAutoReloginAccount: (accountId: string) => {
            if (!wxRecovery) return false;
            return wxRecovery.canAutoRelogin(accountId);
        },
        altStealCoordinator,
    });
    const dataProvider = createDataProvider({
        workers,
        globalLogs: GLOBAL_LOGS,
        accountLogs: ACCOUNT_LOGS,
        sceneLogs,
        store,
        getAccounts: store.getAccounts,
        callWorkerApi,
        buildDefaultStatus,
        normalizeStatusForPanel,
        filterLogs,
        addAccountLog,
        nextConfigRevision,
        broadcastConfigToWorkers,
        buildConfigSnapshotForAccount,
        broadcastGameConfigReload,
        // 启停走本地自动刷新器（启动前换码/会话恢复/五分钟重登排程统一管理），
        // 不接上游 prepareAccountForStart：其启动前换码已被 startAccount 的
        // issue() 覆盖（含多渠道 refreshCodeForStartup），再接会重复申请一次性
        // Code 且绕过刷新器的锁与代次保护，失败也失去五分钟重登排程。
        startWorker: autoCodeRefresh.startAccount,
        stopWorker: async (accountRef: any) => {
            const id = String(typeof accountRef === 'object' ? accountRef.id : accountRef);
            autoCodeRefresh.stopAccount(id);
            const account = store.getAccounts().accounts.find((entry: any) => String(entry.id) === id);
            if (account) await stopAccountWorker(account);
        },
        restartWorker: autoCodeRefresh.restartAccount,
        rescheduleAutoCodeRefresh: autoCodeRefresh.rescheduleAccount,
        refreshAccountCode: autoCodeRefresh.refreshAccountCode,
        // 手动启停同步上游保活状态（停机暂停保活后手动启动需重新挂载预检）；
        // stopAccount 内部亦会调用 onManualStop，重复调用为幂等清理。
        onManualStart: (accountId: string) => wxRecovery?.onManualStart(accountId),
        onManualStop: (accountId: string) => wxRecovery?.onManualStop(accountId),
        onAccountDeleted: (accountId: string) => wxRecovery?.forgetAccount(accountId),
        onWxCredentialBound: (accountId: string) => {
            // onCredentialBound 内部已 bindCredential 并重置刷新排程，避免重复绑定；
            // 再广播配置（刷新 autoReloginCapable）并返回上游状态。
            autoCodeRefresh.onCredentialBound(accountId);
            broadcastConfigToWorkers(accountId);
            return wxRecovery?.getStatus(accountId) || null;
        },
        onWxReloginConfigChanged: () => {
            // 不调用上游全量重排：会为已停账号重新挂保活，与停机暂停保活冲突，
            // 且重登排程统一由五分钟刷新器管理；仅广播 autoReloginCapable 变化。
            broadcastConfigToWorkers();
        },
        getWxRecoveryStatus: (accountId: string) => wxRecovery?.getStatus(accountId) || null,
    });

    runtimeEvents.on('log', (entry: any) => {
        if (onLog) onLog(entry, entry && entry.accountId ? entry.accountId : '', entry && entry.accountName ? entry.accountName : '');
    });
    runtimeEvents.on('account_log', (entry: any) => {
        if (onAccountLog) onAccountLog(entry);
    });

    function broadcastConfigToWorkers(targetAccountId = ''): void {
        const targetId = String(targetAccountId || '').trim();
        for (const [accId, worker] of Object.entries(workers)) {
            if (targetId && String(accId) !== targetId) continue;
            const snapshot = {
                ...buildConfigSnapshotForAccount(accId),
                autoReloginCapable: !!(wxRecovery && wxRecovery.canAutoRelogin(accId)),
            };
            try {
                (worker as any).process.send({ type: 'config_sync', config: snapshot });
            } catch {
                // ignore IPC failures for exited workers
            }
        }
    }

    function broadcastGameConfigReload(): void {
        for (const worker of Object.values(workers)) {
            try {
                (worker as any).process.send({ type: 'reload_config' });
            } catch {
                // ignore IPC failures for exited workers
            }
        }
    }

    async function startAllAccounts(): Promise<void> {
        const accounts = (store.getAccounts().accounts || []).filter((account: any) => account.autoStart !== false);
        if (accounts.length > 0) {
            log('系统', `发现 ${accounts.length} 个账号，正在启动...`);
            for (const acc of accounts) await autoCodeRefresh.startAccount(acc);
        } else {
            log('系统', '未发现账号，请访问管理面板添加账号');
        }
    }

    async function start(options: { startAdminServer?: boolean; autoStartAccounts?: boolean } = {}): Promise<void> {
        const shouldStartAdminServer = options.startAdminServer !== false;
        const shouldAutoStartAccounts = options.autoStartAccounts !== false && processRef.env.FARM_AUTO_START !== '0';

        const savedSystemConfig = store.getSystemConfig();
        if (savedSystemConfig) {
            updateRuntimeConfig(savedSystemConfig);
            log('系统', `已加载系统配置: serverUrl=${savedSystemConfig.serverUrl}, clientVersion=${savedSystemConfig.clientVersion}, platform=${savedSystemConfig.platform}`);
        }

        if (shouldStartAdminServer && startAdminServer) {
            startAdminServer(dataProvider);
        }

        if (processRef.env.FARM_SESSION_SOCKET) {
            const sessions = await listHostedSessions();
            for (const account of store.getAccounts().accounts) {
                const session = findAccountSession(sessions, account);
                if (session) {
                    if (startWorker(account, session.sessionId)) autoCodeRefresh.adoptAccount(account);
                } else if (shouldAutoStartAccounts && account.autoStart !== false) {
                    await autoCodeRefresh.startAccount(account);
                }
            }
        } else if (shouldAutoStartAccounts) {
            await startAllAccounts();
        }
    }

    function stopAllAccounts(): void {
        autoCodeRefresh.stopAll();
        for (const accountId of Object.keys(workers)) {
            stopWorker(accountId);
        }
    }

    async function detachAllWorkers(): Promise<void> {
        autoCodeRefresh.stopAll();
        await detachManagedWorkers();
    }

    function shutdown(): void {
        altStealCoordinator.shutdown();
        stopAllAccounts();
    }

    return {
        store,
        runtimeEvents,
        workers,
        dataProvider,
        start,
        startAllAccounts,
        stopAllAccounts,
        detachAllWorkers,
        shutdown,
        broadcastConfigToWorkers,
        broadcastGameConfigReload,
        startWorker,
        stopWorker,
        restartWorker,
        callWorkerApi,
        log,
        addAccountLog,
    };
}

module.exports = {
    createRuntimeEngine,
};
