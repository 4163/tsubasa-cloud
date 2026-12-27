import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MAX_OAUTH_IMPORT_BYTES, type LeaseTier } from '../../../shared/lanAccess.js';
import { client, authorizeDemoAccount } from '../../api.js';
import { useCopiedFeedback } from '../../hooks/useCopiedFeedback.js';
import type { AccountItem, ClientFileRecord, DiscoveredAccount } from '../../types.js';
import { copyTextToClipboard } from '../../utils/format.js';
import { invalidateShareInspectCache } from '../../utils/queryCache.js';
import { extractErrorMessage, readResponseError, reportDevError } from '../../utils/workspaceHelpers.js';
import type { useAccountOperationJobs } from '../../hooks/useAccountOperationJobs.js';

export async function requestAccountEnabled(id: string, enabled: boolean) {
  const res = enabled
    ? await client.api.accounts[':id'].enable.$post({ param: { id } })
    : await client.api.accounts[':id'].disable.$post({ param: { id } });
  if (!res.ok) {
    throw new Error(await readResponseError(res, enabled ? 'Failed to enable drive' : 'Failed to disable drive'));
  }
}

export function parseAccountRemovalResult(result: {
  queued: boolean;
  jobId?: string | null;
  removed: boolean;
  lastError?: string | null;
}) {
  if (result.queued === true && typeof result.jobId === 'string' && result.jobId.trim()) return result.jobId;
  if (result.queued === false && result.removed === true) return null;
  throw new Error(result.lastError || 'Account removal was not confirmed');
}

export async function requestAccountRemoval(id: string, excludeAccountIds?: string[]) {
  const res = excludeAccountIds
    ? await client.api.accounts[':id'].evacuate.$post({
        param: { id }, json: { removeAfter: true, excludeAccountIds },
      })
    : await client.api.accounts[':id'].$delete({ param: { id } });
  if (!res.ok) throw new Error(await readResponseError(res, 'Failed to remove drive'));
  return parseAccountRemovalResult(await res.json());
}

export interface DriveActionModalState {
  isOpen: boolean;
  account: AccountItem | null;
  isLoading: boolean;
  errorMessage: string | null;
}

export interface UseAccountLifecycleOptions {
  activePoolIdRef: React.MutableRefObject<number>;
  clientTier?: LeaseTier;
  accountItems: AccountItem[];
  files: ClientFileRecord[];
  trashedFiles: ClientFileRecord[];
  loadedTrashPoolIdRef: React.RefObject<number | null>;
  trashStaleRef: React.MutableRefObject<boolean>;
  trackEvacuation: ReturnType<typeof useAccountOperationJobs>['trackEvacuation'];
  refreshAccountData: (poolId: number) => Promise<void>;
  loadClusterData: (targetPoolId?: number) => Promise<DiscoveredAccount[] | undefined>;
  loadTrashFiles: (targetPoolId?: number) => Promise<void>;
  presentAuthorizedAccount: (opts: {
    accountFilterId?: string;
    targetPool: number;
    conflictsCount: number;
  }) => Promise<void>;
}

export function useAccountLifecycle({
  activePoolIdRef,
  clientTier = 'desktop-web',
  accountItems,
  files,
  trashedFiles,
  loadedTrashPoolIdRef,
  trashStaleRef,
  trackEvacuation,
  refreshAccountData,
  loadClusterData,
  loadTrashFiles,
  presentAuthorizedAccount,
}: UseAccountLifecycleOptions) {
  const [isImporting, setIsImporting] = useState<boolean>(false);
  const [sidebarError, setSidebarError] = useState<string | null>(null);
  const [driveActionModal, setDriveActionModal] = useState<DriveActionModalState>({
    isOpen: false,
    account: null,
    isLoading: false,
    errorMessage: null,
  });
  const executingDriveActionRef = useRef(false);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const [authUrls, setAuthUrls] = useState<Record<string, string>>({});
  const authUrlsRef = useRef(authUrls);
  authUrlsRef.current = authUrls;
  const authUrlExpiresAtRef = useRef<Record<string, number>>({});
  const [authUrlErrors, setAuthUrlErrors] = useState<Record<string, boolean>>({});
  const authUrlErrorsRef = useRef(authUrlErrors);
  authUrlErrorsRef.current = authUrlErrors;
  const [desktopOnlyAuthIds, setDesktopOnlyAuthIds] = useState<Record<string, boolean>>({});
  const desktopOnlyAuthIdsRef = useRef(desktopOnlyAuthIds);
  desktopOnlyAuthIdsRef.current = desktopOnlyAuthIds;
  const pendingAuthRequestsRef = useRef<Set<string>>(new Set());
  const { copiedKey: copiedAuthUrlId, markCopied: markCopiedAuthUrl } = useCopiedFeedback<string>({
    durationMs: 3000,
  });
  const [authorizingAccountId, setAuthorizingAccountId] = useState<string | null>(null);
  const authorizingRef = useRef(false);

  const fetchAccountAuthUrl = useCallback(async (accountId: string): Promise<string | null> => {
    const res = await client.api.accounts['auth-url'][':id'].$get({
      param: { id: accountId },
      query: {},
    });
    if (res.ok) {
      const data = await res.json();
      if ('url' in data && data.url) {
        setAuthUrls((prev) => (prev[accountId] === data.url ? prev : { ...prev, [accountId]: data.url }));
        if ('expiresAt' in data && typeof data.expiresAt === 'number') {
          authUrlExpiresAtRef.current[accountId] = data.expiresAt;
        } else {
          delete authUrlExpiresAtRef.current[accountId];
        }
        setAuthUrlErrors((prev) => (prev[accountId] ? { ...prev, [accountId]: false } : prev));
        setDesktopOnlyAuthIds((prev) => (prev[accountId] ? { ...prev, [accountId]: false } : prev));
        return data.url;
      }
      setAuthUrlErrors((prev) => (prev[accountId] ? prev : { ...prev, [accountId]: true }));
      return null;
    }
    if (res.status === 403) {
      const body = (await res.json().catch(() => null)) as { code?: unknown } | null;
      if (body?.code === 'OAUTH_DESKTOP_ONLY') {
        setDesktopOnlyAuthIds((prev) => (prev[accountId] ? prev : { ...prev, [accountId]: true }));
        setAuthUrlErrors((prev) => (prev[accountId] ? { ...prev, [accountId]: false } : prev));
        return null;
      }
    }
    setAuthUrlErrors((prev) => (prev[accountId] ? prev : { ...prev, [accountId]: true }));
    return null;
  }, []);

  useEffect(() => {
    if (!__DEMO_MODE__ && clientTier === 'mobile') return;
    for (const acc of accountItems) {
      if (
        !acc.authorized &&
        !authUrlsRef.current[acc.id] &&
        !authUrlErrorsRef.current[acc.id] &&
        !desktopOnlyAuthIdsRef.current[acc.id] &&
        !pendingAuthRequestsRef.current.has(acc.id)
      ) {
        pendingAuthRequestsRef.current.add(acc.id);
        fetchAccountAuthUrl(acc.id)
          .catch(() => {
            setAuthUrlErrors((prev) => (prev[acc.id] ? prev : { ...prev, [acc.id]: true }));
          })
          .finally(() => {
            pendingAuthRequestsRef.current.delete(acc.id);
          });
      }
    }
  }, [accountItems, clientTier, fetchAccountAuthUrl]);

  const handleCopyAuthUrl = useCallback(async (accountId: string) => {
    if (!__DEMO_MODE__ && clientTier === 'mobile') return;
    const expiresAt = authUrlExpiresAtRef.current[accountId];
    const isExpired = typeof expiresAt === 'number' && Date.now() >= expiresAt - 5_000;
    let url = !isExpired ? authUrlsRef.current[accountId] : undefined;
    if (!url) {
      setAuthUrlErrors((prev) => (prev[accountId] ? { ...prev, [accountId]: false } : prev));
      try {
        url = (await fetchAccountAuthUrl(accountId)) ?? undefined;
      } catch (err) {
        setAuthUrlErrors((prev) => ({ ...prev, [accountId]: true }));
        reportDevError('fetch auth URL failed', err);
      }
    }

    if (url) {
      const copied = await copyTextToClipboard(url);
      if (!copied) return;
      markCopiedAuthUrl(accountId);
    }
  }, [clientTier, fetchAccountAuthUrl, markCopiedAuthUrl]);

  const clearSidebarError = useCallback(() => {
    setSidebarError(null);
  }, []);

  const surfaceSidebarError = useCallback(
    (context: string, err: unknown, fallback: string, formatMessage?: (message: string) => string) => {
      const extracted = extractErrorMessage(err, fallback);
      setSidebarError(formatMessage ? formatMessage(extracted) : extracted);
      reportDevError(context, err instanceof Error ? err : extracted);
    },
    []
  );

  const handleImportOAuth = useCallback(
    async (file: File) => {
      setSidebarError(null);
      setIsImporting(true);
      const poolId = activePoolIdRef.current;
      try {
        if (__DEMO_MODE__) {
          if (!file.name.toLowerCase().endsWith('.json')) {
            const msg = 'Select a .json file to import an account.';
            if (activePoolIdRef.current === poolId) {
              surfaceSidebarError('importOAuth', msg, msg);
            }
            return;
          }

          const res = await client.api.accounts.oauth.import.$post({
            json: {
              filename: file.name,
              content: '',
              poolId,
            },
          });

          if (res.ok) {
            invalidateShareInspectCache();
            await loadClusterData(poolId);
          } else {
            const msg = await readResponseError(res, 'Failed to import OAuth credentials');
            if (activePoolIdRef.current === poolId) {
              surfaceSidebarError('importOAuth', msg, 'Failed to import OAuth credentials');
            }
          }
          return;
        }

        if (file.size > MAX_OAUTH_IMPORT_BYTES) {
          const msg = 'OAuth credential file exceeds 64 KiB.';
          if (activePoolIdRef.current === poolId) {
            surfaceSidebarError('importOAuth', msg, msg);
          }
          return;
        }

        const text = await file.text();
        const serializedPayload = JSON.stringify({
          filename: file.name,
          content: text,
          poolId,
        });
        if (new TextEncoder().encode(serializedPayload).byteLength > MAX_OAUTH_IMPORT_BYTES) {
          const msg = 'OAuth credential file exceeds 64 KiB.';
          if (activePoolIdRef.current === poolId) {
            surfaceSidebarError('importOAuth', msg, msg);
          }
          return;
        }

        if (file.name.toLowerCase().endsWith('.json') || text.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(text);
            if (parsed.web && !parsed.installed) {
              const msg = "Uploaded credential is 'Web application'; Tsubasa requires 'Desktop app' credentials.";
              if (activePoolIdRef.current === poolId) {
                surfaceSidebarError('importOAuth', msg, msg);
              }
              return;
            }
          } catch {
          }
        }

        const res = await client.api.accounts.oauth.import.$post({
          json: {
            filename: file.name,
            content: text,
            poolId,
          },
        });

        if (res.ok) {
          invalidateShareInspectCache();
          const result = await res.json();
          if (result.authorized && result.accountId) {
            const targetPool =
              'poolId' in result && typeof result.poolId === 'number'
                ? result.poolId
                : activePoolIdRef.current;
            const conflictsCount =
              'conflictsCount' in result && typeof result.conflictsCount === 'number'
                ? result.conflictsCount
                : 0;
            await presentAuthorizedAccount({
              accountFilterId: result.accountId,
              targetPool,
              conflictsCount,
            });
          } else {
            await loadClusterData();
          }
        } else {
          const msg = await readResponseError(res, 'Failed to import OAuth credentials');
          if (activePoolIdRef.current === poolId) {
            surfaceSidebarError('importOAuth', msg, 'Failed to import OAuth credentials');
          }
        }
      } catch (err) {
        if (activePoolIdRef.current === poolId) {
          surfaceSidebarError('importOAuth', err, 'Failed to import OAuth credentials');
        }
      } finally {
        setIsImporting(false);
      }
    },
    [activePoolIdRef, presentAuthorizedAccount, loadClusterData, surfaceSidebarError]
  );

  const handleAuthorizeDemoAccount = useCallback(
    async (accountId: string) => {
      if (!__DEMO_MODE__ || authorizingRef.current) return;
      authorizingRef.current = true;
      setSidebarError(null);
      setAuthorizingAccountId(accountId);
      const poolId = activePoolIdRef.current;
      try {
        const result = await authorizeDemoAccount(accountId);
        if (!result.ok) {
          throw new Error(result.error || 'Failed to authorize account');
        }
        invalidateShareInspectCache();
        setAuthUrls((prev) => {
          if (!(accountId in prev)) return prev;
          const next = { ...prev };
          delete next[accountId];
          return next;
        });
        setAuthUrlErrors((prev) => {
          if (!(accountId in prev)) return prev;
          const next = { ...prev };
          delete next[accountId];
          return next;
        });
        await presentAuthorizedAccount({
          accountFilterId: result.accountId ?? accountId,
          targetPool: result.poolId ?? poolId,
          conflictsCount: result.conflictsCount ?? 0,
        });
      } catch (err) {
        if (activePoolIdRef.current === poolId) {
          surfaceSidebarError('authorizeDemoAccount', err, 'Failed to authorize account');
        }
      } finally {
        authorizingRef.current = false;
        setAuthorizingAccountId((prev) => (prev === accountId ? null : prev));
      }
    },
    [activePoolIdRef, presentAuthorizedAccount, surfaceSidebarError]
  );

  const setAccountEnabled = useCallback(
    async (accountId: string, enabled: boolean) => {
      const context = enabled ? 'handleEnableAccount' : 'handleDisableAccount';
      const fallback = enabled ? 'Failed to enable drive' : 'Failed to disable drive';
      const acc = accountItems.find((a) => a.id === accountId);
      const rawEmail = acc?.email;
      const accountLabel =
        (acc?.displayName && acc.displayName !== rawEmail ? acc.displayName : undefined) ||
        rawEmail ||
        accountId;
      const formatError = (msg: string) => {
        const lower = msg.toLowerCase();
        const mentionsAccount =
          lower.includes(accountId.toLowerCase()) ||
          lower.includes(accountLabel.toLowerCase()) ||
          Boolean(rawEmail && lower.includes(rawEmail.toLowerCase()));

        return mentionsAccount ? msg : `${accountLabel} ${msg}`;
      };

      setSidebarError(null);
      const poolId = activePoolIdRef.current;
      try {
        await requestAccountEnabled(accountId, enabled);
        invalidateShareInspectCache();
        await loadClusterData(poolId);
      } catch (err) {
        if (activePoolIdRef.current === poolId) {
          surfaceSidebarError(context, err, fallback, formatError);
        }
      }
    },
    [activePoolIdRef, accountItems, loadClusterData, surfaceSidebarError]
  );

  const handleDisableAccount = useCallback(
    (accountId: string) => setAccountEnabled(accountId, false),
    [setAccountEnabled]
  );

  const handleEnableAccount = useCallback(
    (accountId: string) => setAccountEnabled(accountId, true),
    [setAccountEnabled]
  );

  const handleOpenDriveAction = useCallback(
    (account: AccountItem) => {
      const poolId = activePoolIdRef.current;
      if (loadedTrashPoolIdRef.current !== poolId || trashStaleRef.current) {
        void loadTrashFiles(poolId);
      }
      setDriveActionModal({
        isOpen: true,
        account,
        isLoading: false,
        errorMessage: null,
      });
    },
    [activePoolIdRef, loadedTrashPoolIdRef, trashStaleRef, loadTrashFiles]
  );

  const handleDisableAccountItem = useCallback(
    (acc: AccountItem) => {
      void handleDisableAccount(acc.id);
    },
    [handleDisableAccount]
  );

  const handleRemoveAccountItem = useCallback(
    (acc: AccountItem) => {
      handleOpenDriveAction(acc);
    },
    [handleOpenDriveAction]
  );

  const handleConfirmDriveAction = useCallback(async () => {
    const { account } = driveActionModal;
    if (!mountedRef.current || !account || executingDriveActionRef.current) return;
    executingDriveActionRef.current = true;
    const poolId = activePoolIdRef.current;

    setDriveActionModal((prev) => ({ ...prev, isLoading: true, errorMessage: null }));

    try {
      const jobId = await requestAccountRemoval(account.id);
      if (!mountedRef.current) return;
      setDriveActionModal((prev) => ({ ...prev, isOpen: false, isLoading: false }));
      if (jobId) {
        void trackEvacuation(account.id, jobId).then((job) => {
          if (mountedRef.current && activePoolIdRef.current === poolId && job.status !== 'completed') {
            setSidebarError(job.pauseReason || job.lastError || `Evacuation ${job.status}`);
          }
        }).catch((error) => {
          if (mountedRef.current && activePoolIdRef.current === poolId) {
            setSidebarError(extractErrorMessage(error, 'Could not check removal'));
          }
        }).finally(() => {
          if (mountedRef.current) return refreshAccountData(poolId);
        });
        return;
      }
      await refreshAccountData(poolId);
    } catch (err) {
      if (!mountedRef.current) return;
      if (activePoolIdRef.current === poolId) {
        setDriveActionModal((prev) => ({
          ...prev,
          isLoading: false,
          errorMessage: err instanceof Error ? err.message : String(err),
        }));
      } else {
        setDriveActionModal((prev) => ({ ...prev, isLoading: false }));
      }
    } finally {
      executingDriveActionRef.current = false;
    }
  }, [driveActionModal, activePoolIdRef, trackEvacuation, refreshAccountData]);

  const driveFiles = useMemo(() => {
    const targetAccountId = driveActionModal.account?.id;
    if (!targetAccountId) return [];
    const byId = new Map<string, ClientFileRecord>();
    for (const f of files) {
      if (f.accountId === targetAccountId) byId.set(f.id, f);
    }
    for (const f of trashedFiles) {
      if (f.accountId === targetAccountId && !byId.has(f.id)) byId.set(f.id, f);
    }
    return Array.from(byId.values());
  }, [files, trashedFiles, driveActionModal.account?.id]);
  const driveFilesCount = driveFiles.length;
  const driveTotalBytes = driveFiles.reduce((sum, f) => sum + (f.sizeBytes || 0), 0);

  return {
    isImporting,
    sidebarError,
    clearSidebarError,
    driveActionModal,
    setDriveActionModal,
    handleImportOAuth,
    handleDisableAccount,
    handleEnableAccount,
    handleOpenDriveAction,
    handleDisableAccountItem,
    handleRemoveAccountItem,
    handleConfirmDriveAction,
    driveFiles,
    driveFilesCount,
    driveTotalBytes,
    authUrls,
    authUrlErrors,
    desktopOnlyAuthIds,
    copiedAuthUrlId,
    handleCopyAuthUrl,
    authorizingAccountId,
    handleAuthorizeDemoAccount,
  };
}
