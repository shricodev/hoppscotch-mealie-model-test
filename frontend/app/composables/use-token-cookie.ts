export function getTokenCookieOptions() {
  const { $appInfo } = useNuxtApp();

  const isSecureConnection = $appInfo.production && window?.location?.protocol === "https:";
  const isEmbedded = isSecureConnection && window?.self !== window?.top;

  // The cookie intentionally outlives the access token (tokenTime hours): the backend accepts
  // token refreshes for up to tokenTime hours after the token expires, so the client must keep
  // the expired token to exchange it for a new one. Capped at 400 days because some browsers
  // (WebKit) reject longer-lived cookies, matching the backend's TOKEN_TIME limit.
  const maxAgeHours = Math.min($appInfo.tokenTime * 2, 400 * 24);

  return {
    maxAge: maxAgeHours * 60 * 60,
    secure: isSecureConnection,
    sameSite: (isEmbedded ? "none" : "lax") as "none" | "lax",
    partitioned: isEmbedded,
  };
}
