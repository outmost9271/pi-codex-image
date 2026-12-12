import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type AuthLookup = Pick<ExtensionContext["modelRegistry"], "getProviderAuth">;
export type Credentials = { token: string; account: string };

// Resolve on each call: Pi owns token refresh, logout and workspace selection.
export async function resolveCodexAuth(registry: AuthLookup, signal?: AbortSignal): Promise<Credentials> {
  const login = "Sign in with /login openai-codex.";
  signal?.throwIfAborted();
  // Pi owns the refresh operation, but a cancelled tool needn't wait for it.
  const lookup = registry.getProviderAuth("openai-codex").catch(() => {
    throw new Error(`Codex sign-in or refresh failed. ${login}`);
  });
  const resolved = await new Promise<Awaited<typeof lookup>>((resolve, reject) => {
    const abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    lookup.then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
  });
  const token = resolved?.auth.apiKey;
  if (resolved?.source !== "OAuth" || !token || !/^[\w.-]+$/.test(token)) throw new Error(login);

  // Forward only the account ID, never arbitrary provider or model headers.
  let account: unknown = Object.entries(resolved.auth.headers ?? {})
    .find(([name]) => name.toLowerCase() === "chatgpt-account-id")?.[1];
  if (!account) {
    try {
      const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
      account = claims["https://api.openai.com/auth"]?.chatgpt_account_id;
    } catch { /* Report an actionable error without exposing the token. */ }
  }
  if (typeof account !== "string" || !/^[\w-]{1,128}$/.test(account)) {
    throw new Error(`Missing Codex account information. ${login}`);
  }
  return { token, account };
}
