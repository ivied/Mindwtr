import { SyncConfigurationSection } from './sync/SyncConfigurationSection';
import { WebAccountSection } from './sync/WebAccountSection';
import { SyncStatusSection } from './sync/SyncStatusSection';
import type { SettingsSyncPageProps } from './sync/types';
import { isValidHttpUrl } from './sync/sync-page-utils';
import { isConnectionAllowed, SYNC_LOCAL_INSECURE_URL_OPTIONS } from '@mindwtr/core';

export function SettingsSyncPage(props: SettingsSyncPageProps) {
    const {
        cloudProvider,
        cloudUrl,
        syncBackend,
        syncPath,
        webdavUrl,
    } = props;

    const isMacOS = typeof navigator !== 'undefined'
        && /mac/i.test(`${navigator.platform || ''} ${navigator.userAgent || ''}`);
    const webdavUrlError = webdavUrl.trim() ? !isValidHttpUrl(webdavUrl.trim()) : false;
    const cloudUrlError = cloudUrl.trim() ? !isValidHttpUrl(cloudUrl.trim()) : false;
    const webdavConnectionAllowed = !webdavUrlError && webdavUrl.trim()
        ? isConnectionAllowed(webdavUrl.trim(), {
            ...SYNC_LOCAL_INSECURE_URL_OPTIONS,
            allowInsecureHttp: props.webdavAllowInsecureHttp,
        })
        : !webdavUrl.trim();
    const cloudConnectionAllowed = !cloudUrlError && cloudUrl.trim()
        ? isConnectionAllowed(cloudUrl.trim(), {
            ...SYNC_LOCAL_INSECURE_URL_OPTIONS,
            allowInsecureHttp: props.cloudAllowInsecureHttp,
        })
        : !cloudUrl.trim();
    const isSyncTargetValid =
        syncBackend === 'file'
            ? !!syncPath.trim()
            : syncBackend === 'cloudkit'
                ? true
                : syncBackend === 'webdav'
                    ? !!webdavUrl.trim() && !webdavUrlError && webdavConnectionAllowed
                    : syncBackend === 'cloud'
                        ? (cloudProvider === 'selfhosted'
                            ? !!cloudUrl.trim() && !cloudUrlError && cloudConnectionAllowed
                            : props.dropboxConfigured && !!props.dropboxAppKey.trim() && props.dropboxConnected)
                        : false;

    return (
        <div className="space-y-8">
            <WebAccountSection />
            <SyncConfigurationSection
                {...props}
                isMacOS={isMacOS}
                webdavUrlError={webdavUrlError}
                cloudUrlError={cloudUrlError}
            />
            <SyncStatusSection
                t={props.t}
                syncPreferences={props.syncPreferences}
                onUpdateSyncPreferences={props.onUpdateSyncPreferences}
                isSyncTargetValid={isSyncTargetValid}
                onSyncNow={props.onSyncNow}
                isSyncing={props.isSyncing}
                syncQueued={props.syncQueued}
                syncLastResult={props.syncLastResult}
                syncLastResultAt={props.syncLastResultAt}
                syncError={props.syncError}
                lastSyncDisplay={props.lastSyncDisplay}
                lastSyncStatus={props.lastSyncStatus}
                lastSyncStats={props.lastSyncStats}
                lastSyncHistory={props.lastSyncHistory}
                conflictCount={props.conflictCount}
                lastSyncError={props.lastSyncError}
                snapshots={props.snapshots}
                isLoadingSnapshots={props.isLoadingSnapshots}
                isRestoringSnapshot={props.isRestoringSnapshot}
                onRestoreSnapshot={props.onRestoreSnapshot}
            />
        </div>
    );
}
