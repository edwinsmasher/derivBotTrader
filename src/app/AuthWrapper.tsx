import React from 'react';
import Cookies from 'js-cookie';
import ErrorModal from '@/components/error-modal';
import ChunkLoader from '@/components/loader/chunk-loader';
import PageError from '@/components/page-error';
import { getAuthError, getDefaultError } from '@/components/shared/utils/constants/error';
import { generateDerivApiInstance } from '@/external/bot-skeleton/services/api/appId';
import { observer as globalObserver } from '@/external/bot-skeleton/utils/observer';
import { clearAuthData } from '@/utils/auth-utils';
import { localize } from '@deriv-com/translations';
import { URLUtils } from '@deriv-com/utils';
import App from './App';

/**
 * AuthWrapper
 *
 * Responsibilities:
 *  - Parse tokens from callback URL (token, token1..N + acct1..N + cur1..N)
 *  - Try each returned token until one authorizes against the API
 *  - Persist the localStorage keys the app expects (authToken, active_loginid, accountsList, clientAccounts, client.country)
 *  - Set logged_state cookie
 *  - Clean callback params from URL and reload once so app stores initialize from persisted state
 *  - On subsequent load (after reload flag), validate stored token and initialize without reloading again
 *
 * Debug: many console.info / warn / error statements to help trace the flow.
 */

/* Helpers */
const maskToken = (t?: string) => {
    if (!t) return '';
    try {
        if (t.length <= 12) return t.replace(/.(?=.{4})/g, '*');
        return `${t.slice(0, 6)}...${t.slice(-4)}`;
    } catch {
        return '***masked***';
    }
};

const BUILD_AFFILIATE_APP_ID: string =
    typeof process !== 'undefined' && (process as any).env && (process as any).env.AFFILIATE_APP_ID
        ? String((process as any).env.AFFILIATE_APP_ID)
        : '';

/* Parse token/acct pairs from URL if URLUtils didn't produce them */
const inferLoginInfoFromUrl = (): URLUtils.LoginInfo[] => {
    const urlParams = new URLSearchParams(window.location.search);
    const inferred: URLUtils.LoginInfo[] = [];

    // legacy single token
    const single_token = urlParams.get('token');
    const single_acct = urlParams.get('acct');
    const single_cur = urlParams.get('cur') || undefined;
    if (single_token) {
        inferred.push({ loginid: single_acct ?? '', token: single_token, currency: single_cur } as unknown as URLUtils.LoginInfo);
    }

    // token1, token2 ... acct1, acct2 ...
    for (const [key, value] of Array.from(urlParams.entries())) {
        const m = key.match(/^token(\d+)$/i);
        if (m) {
            const idx = m[1];
            const token_val = value;
            const acct_key = `acct${idx}`;
            const cur_key = `cur${idx}`;
            const acct_val = urlParams.get(acct_key) ?? '';
            const cur_val = urlParams.get(cur_key) ?? undefined;
            inferred.push({ loginid: acct_val, token: token_val, currency: cur_val } as unknown as URLUtils.LoginInfo);
        }
    }

    return inferred;
};

/* Try to authorize a token using generateDerivApiInstance, return authorize response on success */
const tryAuthorizeToken = async (token: string) => {
    try {
        const api = await generateDerivApiInstance();
        if (!api) {
            console.warn('[AuthWrapper] generateDerivApiInstance returned falsy api');
            return { ok: false, error: 'no_api' };
        }
        try {
            const { authorize, error } = await api.authorize(token);
            try {
                api.disconnect();
            } catch {
                // ignore disconnect errors
            }
            if (error) return { ok: false, error };
            if (authorize) return { ok: true, authorize };
        } catch (e) {
            console.error('[AuthWrapper] exception during authorize', e);
            return { ok: false, error: e };
        }
    } catch (e) {
        console.error('[AuthWrapper] generateDerivApiInstance failed', e);
        return { ok: false, error: e };
    }
    return { ok: false, error: 'unknown' };
};

/* Persist session keys localStorage/cookie that app expects */
const persistSession = (authorize_response: any, loginInfo: URLUtils.LoginInfo[], authorized_token: string) => {
    try {
        if (authorize_response?.country) {
            localStorage.setItem('client.country', authorize_response.country);
        }

        const firstId = authorize_response?.account_list?.[0]?.loginid ?? loginInfo?.[0]?.loginid ?? '';

        const accountsList: Record<string, string> = {};
        const clientAccounts: Record<string, { loginid: string; token: string; currency?: string }> = {};

        if (Array.isArray(loginInfo) && loginInfo.length) {
            for (const info of loginInfo) {
                if (info && info.loginid && info.token) {
                    accountsList[info.loginid] = info.token;
                    clientAccounts[info.loginid] = { loginid: info.loginid, token: info.token, currency: info.currency ?? 'USD' };
                }
            }
        }

        // Ensure at least first account is present
        if (firstId && !(firstId in accountsList) && authorized_token) {
            accountsList[firstId] = authorized_token;
            clientAccounts[firstId] = { loginid: firstId, token: authorized_token, currency: 'USD' };
        }

        localStorage.setItem('accountsList', JSON.stringify(accountsList));
        localStorage.setItem('clientAccounts', JSON.stringify(clientAccounts));
        localStorage.setItem('authToken', authorized_token);
        localStorage.setItem('callback_token', authorized_token);
        if (firstId) localStorage.setItem('active_loginid', firstId);

        // set session cookie to indicate logged state
        document.cookie = 'logged_state=true; path=/';

        console.info('[AuthWrapper] persisted session keys', {
            active_loginid: firstId,
            authToken: maskToken(authorized_token),
            accounts_count: Object.keys(accountsList).length,
        });

        return firstId;
    } catch (e) {
        console.error('[AuthWrapper] failed to persist session keys', e);
        throw e;
    }
};

/* Clean token-related query params from URL (token, tokenN, acctN, curN) and return cleaned URL string */
const cleanTokenQueryParamsAndGetUrl = () => {
    try {
        const url = new URL(window.location.href);
        const keys = Array.from(url.searchParams.keys());
        for (const key of keys) {
            if (/^token(\d*)$/i.test(key) || /^acct(\d*)$/i.test(key) || /^cur(\d*)$/i.test(key) || key === 'token' || key === 'acct' || key === 'cur') {
                url.searchParams.delete(key);
            }
        }
        const cleaned = url.origin + url.pathname + (url.hash || '');
        return cleaned;
    } catch (e) {
        console.warn('[AuthWrapper] cleanTokenQueryParamsAndGetUrl failed', e);
        return window.location.origin + window.location.pathname + (window.location.hash || '');
    }
};

/* Handle callback tokens (loginInfo from URLUtils or inferred) */
const handleCallbackTokens = async (
    loginInfoInput: URLUtils.LoginInfo[],
    paramsToDelete: string[],
    setIsAuthComplete: React.Dispatch<React.SetStateAction<boolean>>,
    setTokenError: React.Dispatch<React.SetStateAction<string | null>>,
    setIsAuthError: React.Dispatch<React.SetStateAction<boolean>>
) => {
    console.info('[AuthWrapper] handleCallbackTokens start');

    // Use provided loginInfo if present; otherwise infer from raw URL
    let loginInfo = Array.isArray(loginInfoInput) && loginInfoInput.length ? loginInfoInput.slice() : inferLoginInfoFromUrl();
    console.info('[AuthWrapper] loginInfo to process:', loginInfo.map(i => ({ loginid: i.loginid, token: maskToken(i.token) })));

    // If no tokens available, bail out
    if (!loginInfo || loginInfo.length === 0) {
        console.info('[AuthWrapper] no tokens found to process from URL');
        setIsAuthComplete(true);
        return;
    }

    // Remove account_type only if both token and account_type present (preserve old behaviour)
    try {
        const urlParams = new URLSearchParams(window.location.search);
        const tokenFromUrl = urlParams.get('token');
        const accountType = urlParams.get('account_type');
        if (tokenFromUrl && accountType) {
            try {
                localStorage.setItem('account_type', accountType);
                console.info('[AuthWrapper] set account_type from URL:', accountType);
            } catch (e) {
                console.warn('[AuthWrapper] unable to set account_type in localStorage', e);
            }
        }
    } catch (e) {
        // ignore
    }

    // Try each token until one authorizes
    let authorized_token: string | null = null;
    let authorize_response: any = null;
    let last_error: any = null;

    for (const info of loginInfo) {
        if (!info || !info.token) continue;
        console.info('[AuthWrapper] attempting authorize with token', maskToken(info.token), 'for account', info.loginid);
        const res = await tryAuthorizeToken(info.token);
        if (res.ok) {
            authorized_token = info.token;
            authorize_response = res.authorize;
            console.info('[AuthWrapper] authorize succeeded for token', maskToken(info.token), 'accounts:', authorize_response?.account_list?.map((a: any) => a.loginid));
            break;
        }
        last_error = res.error;
        console.warn('[AuthWrapper] token authorize failed for', maskToken(info.token), res.error);
    }

    if (!authorized_token) {
        console.warn('[AuthWrapper] none of the callback tokens authorized, last_error:', last_error);
        // If invalid token, show auth error; else show default error
        const err_code = last_error?.code ?? last_error?.error?.code;
        if (err_code === 'InvalidToken') {
            try {
                clearAuthData();
            } catch (e) {
                console.warn('[AuthWrapper] clearAuthData failed', e);
            }
            setTokenError(getAuthError().description);
            setIsAuthError(true);
            setIsAuthComplete(true);
            return;
        }
        setTokenError(getDefaultError().description);
        setIsAuthError(false);
        setIsAuthComplete(true);
        return;
    }

    // Persist session and then clean URL + reload once (set session flag to avoid loop)
    try {
        const firstId = persistSession(authorize_response, loginInfo, authorized_token);

        // Clean URL and reload safely
        const cleanedUrl = cleanTokenQueryParamsAndGetUrl();
        try {
            // mark reload flag (so next load doesn't re-process tokens)
            try {
                sessionStorage.setItem('authwrapper_reloaded', '1');
            } catch (e) {
                // ignore sessionStorage errors
            }
            // replace history to remove token params from history
            window.history.replaceState({}, document.title, cleanedUrl);
            // force full reload to let app stores initialize from persisted storage
            window.location.replace(cleanedUrl);
            return; // stop further execution in this run
        } catch (e) {
            console.warn('[AuthWrapper] cleaning URL / reload failed, falling back to completing auth', e);
            setIsAuthComplete(true);
            return;
        }
    } catch (e) {
        console.error('[AuthWrapper] error persisting session after successful authorize', e);
        setTokenError(getDefaultError().description);
        setIsAuthError(false);
        setIsAuthComplete(true);
        return;
    }
};

/* Validate an already-stored token (authToken or callback_token).
   If valid, persist minimal keys and (importantly) DO NOT reload again.
   This path is used on regular app start (no callback tokens) and after the one forced reload. */
const validateStoredToken = async (
    setIsAuthComplete: React.Dispatch<React.SetStateAction<boolean>>,
    setTokenError: React.Dispatch<React.SetStateAction<string | null>>,
    setIsAuthError: React.Dispatch<React.SetStateAction<boolean>>
) => {
    try {
        const stored = window.localStorage.getItem('authToken') || window.localStorage.getItem('callback_token');
        if (!stored) {
            console.info('[AuthWrapper] no stored authToken found for validation');
            setIsAuthComplete(true);
            return;
        }
        console.info('[AuthWrapper] validating stored authToken', maskToken(stored));

        const res = await tryAuthorizeToken(stored);
        if (!res.ok) {
            console.warn('[AuthWrapper] stored token validation failed', res.error);
            try {
                clearAuthData();
            } catch (e) {
                console.warn('[AuthWrapper] clearAuthData failed', e);
            }
            setTokenError(getAuthError().description);
            setIsAuthError(true);
            setIsAuthComplete(true);
            return;
        }

        // Authorized: persist minimal values (country, active_loginid) and mark logged cookie
        const authorize_response = res.authorize;
        if (authorize_response?.country) localStorage.setItem('client.country', authorize_response.country);
        const firstId = authorize_response?.account_list?.[0]?.loginid;
        if (firstId) localStorage.setItem('active_loginid', firstId);
        document.cookie = 'logged_state=true; path=/';

        console.info('[AuthWrapper] stored token validated successfully, accounts:', authorize_response?.account_list?.map((a: any) => a.loginid));
        setIsAuthComplete(true);
        return;
    } catch (e) {
        console.error('[AuthWrapper] validateStoredToken error', e);
        setIsAuthComplete(true);
    }
};

/* Main component */
export const AuthWrapper = () => {
    const [isAuthComplete, setIsAuthComplete] = React.useState(false);
    const [tokenError, setTokenError] = React.useState<string | null>(null);
    const [isAuthError, setIsAuthError] = React.useState(false);

    const { loginInfo, paramsToDelete } = URLUtils.getLoginInfoFromURL();

    React.useEffect(() => {
        const initializeAuth = async () => {
            console.info('[AuthWrapper] initializeAuth start', { loginInfoProvided: !!(loginInfo && loginInfo.length) });

            // If we just reloaded after persisting auth, detect flag and validate stored token (do not attempt another reload)
            try {
                const reloadedFlag = sessionStorage.getItem('authwrapper_reloaded');
                if (reloadedFlag === '1') {
                    console.info('[AuthWrapper] detected authwrapper_reloaded flag; removing flag and validating stored token');
                    try {
                        sessionStorage.removeItem('authwrapper_reloaded');
                    } catch (e) {
                        console.warn('[AuthWrapper] failed to remove authwrapper_reloaded flag', e);
                    }
                    await validateStoredToken(setIsAuthComplete, setTokenError, setIsAuthError);
                    // ensure lang param cleared
                    try {
                        URLUtils.filterSearchParams(['lang']);
                    } catch (e) {
                        console.warn('[AuthWrapper] filterSearchParams failed for lang param', e);
                    }
                    console.info('[AuthWrapper] initializeAuth end (post-reload validate)');
                    return;
                }
            } catch (e) {
                // ignore sessionStorage access errors
            }

            // If URL contains callback tokens (loginInfo), handle them; otherwise validate stored token
            if (loginInfo && loginInfo.length) {
                await handleCallbackTokens(loginInfo, paramsToDelete, setIsAuthComplete, setTokenError, setIsAuthError);
            } else {
                await validateStoredToken(setIsAuthComplete, setTokenError, setIsAuthError);
            }

            // clear language param if present
            try {
                URLUtils.filterSearchParams(['lang']);
            } catch (e) {
                console.warn('[AuthWrapper] filterSearchParams failed for lang param', e);
            }

            setIsAuthComplete(prev => prev || true);
            console.info('[AuthWrapper] initializeAuth end');
        };

        initializeAuth();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [loginInfo, paramsToDelete]);

    // Listen for InvalidToken events coming from other parts of app
    React.useEffect(() => {
        const handleInvalidToken = () => {
            console.warn('[AuthWrapper] globalObserver InvalidToken event received');
            setTokenError(getAuthError().description);
            setIsAuthError(true);
            setIsAuthComplete(true);
        };

        globalObserver.register('InvalidToken', handleInvalidToken);

        return () => {
            globalObserver.unregister('InvalidToken', handleInvalidToken);
        };
    }, []);

    if (!isAuthComplete) {
        console.info('[AuthWrapper] rendering ChunkLoader - initializing auth');
        return <ChunkLoader message={localize('Initializing...')} />;
    }

    if (tokenError && isAuthError) {
        const authError = getAuthError();
        console.error('[AuthWrapper] showing PageError for auth error', authError);
        return (
            <PageError
                header={authError.header}
                messages={[authError.description]}
                redirect_labels={[authError.cta_label]}
                redirect_urls={[window.location.origin]}
                should_redirect={false}
                buttonOnClick={() => {
                    clearAuthData();
                    window.location.href = window.location.origin;
                }}
            />
        );
    }

    if (tokenError) {
        console.error('[AuthWrapper] showing ErrorModal', tokenError);
        return <ErrorModal messages={[tokenError]} />;
    }

    console.info('[AuthWrapper] auth complete - rendering App');
    return <App />;
};

export default AuthWrapper;