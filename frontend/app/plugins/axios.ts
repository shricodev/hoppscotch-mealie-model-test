import axios from "axios";
import type { AxiosRequestConfig } from "axios";
import { alert } from "~/composables/use-toast";
import { refreshAccessToken } from "~/composables/use-auth-backend";
import { getTokenCookieOptions } from "~/composables/use-token-cookie";
import { isSafeRedirectTarget } from "~/lib/validators/redirect";

declare module "axios" {
  interface AxiosRequestConfig {
    suppressAlert?: boolean;
    /** Internal: set on the token refresh request so a failing refresh is not itself retried */
    skipAuthRefreshRetry?: boolean;
    /** Internal: set on a request that was already replayed once after a token refresh */
    _retryAfterAuthRefresh?: boolean;
  }
}

export default defineNuxtPlugin(() => {
  const tokenName = useRuntimeConfig().public.AUTH_TOKEN;
  const axiosInstance = axios.create({
    // timeout removed to allow backend to handle timeouts
    baseURL: "/", // api calls already pass with /api
    withCredentials: true,
  });

  axiosInstance.interceptors.request.use(
    (config) => {
      const token = useCookie(tokenName).value;
      if (token) {
        config.headers.Authorization = `Bearer ${token}`;
      }
      return config;
    },
    (error) => {
      return Promise.reject(error);
    },
  );

  // Add response interceptor
  axiosInstance.interceptors.response.use(
    (response) => {
      if (response?.data?.message && !response.config?.suppressAlert) alert.info(response.data.message as string);
      return response;
    },
    async (error) => {
      if (error?.response?.data?.detail?.message) {
        alert.error(error.response.data.detail.message as string);
      };

      // If we receive a 401 Unauthorized response, the access token may simply have expired
      if (error?.response?.status === 401) {
        // If tokenCookie is not set, we may just be an unauthenticated user using the wrong API,
        // so don't attempt a refresh or redirect
        const tokenCookie = useCookie(tokenName, getTokenCookieOptions());
        if (tokenCookie.value) {
          const originalRequest = error.config as AxiosRequestConfig | undefined;

          // First attempt to transparently refresh the session and replay the original
          // request once, instead of logging the user out on token expiry
          if (
            originalRequest
            && !originalRequest.skipAuthRefreshRetry
            && !originalRequest._retryAfterAuthRefresh
          ) {
            try {
              await refreshAccessToken(axiosInstance, tokenCookie);
              originalRequest._retryAfterAuthRefresh = true;
              return axiosInstance(originalRequest);
            }
            catch {
              // The refresh itself failed, so the session is genuinely no longer valid;
              // fall through to the logout handling below
            }
          }

          tokenCookie.value = null;

          // Disable beforeunload warnings to prevent "Are you sure you want to leave?" popups
          window.onbeforeunload = null;

          const target = window.location.pathname + window.location.search;
          const redirect = isSafeRedirectTarget(target) && target !== "/login" ? `?redirect=${encodeURIComponent(target)}` : "";
          window.location.href = `/login${redirect}`;
        }
      }

      return Promise.reject(error);
    },
  );

  return {
    provide: {
      axios: axiosInstance,
    },
  };
});
