const TOKEN_KEY = "gldnpass_operator_token";
export const BACKEND_URL = (
  typeof import.meta.env.VITE_BACKEND_URL === "string"
    ? import.meta.env.VITE_BACKEND_URL
    : ""
).replace(/\/+$/, "");

export const getToken = (): string => localStorage.getItem(TOKEN_KEY) || "";
export const setToken = (token: string) => localStorage.setItem(TOKEN_KEY, token);
export const clearToken = () => localStorage.removeItem(TOKEN_KEY);

type ApiResponse<T> = { data: T };
type ApiError = { response: { status: number; data: any } };

async function request<T>(
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = { accept: "application/json" };
  const token = getToken();
  if (token) headers["X-Operator-Token"] = token;
  Object.assign(headers, extraHeaders);
  if (body !== undefined) headers["content-type"] = "application/json";

  const response = await fetch(`${BACKEND_URL}/api${path.startsWith("/") ? path : `/${path}`}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: method === "GET" ? "no-store" : "default",
  });
  const text = await response.text();
  let data: any = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { detail: text };
    }
  }
  if (!response.ok) {
    const error: ApiError = { response: { status: response.status, data } };
    throw error;
  }
  return { data: data as T };
}

export const api = {
  get: <T = any>(path: string, options?: { headers?: Record<string, string> }) =>
    request<T>("GET", path, undefined, options?.headers),
  post: <T = any>(path: string, body?: unknown) => request<T>("POST", path, body),
  put: <T = any>(path: string, body?: unknown) => request<T>("PUT", path, body),
  delete: <T = any>(path: string) => request<T>("DELETE", path),
};

export const errMsg = (error: any): string =>
  error?.response?.data?.detail || error?.message || "Request failed";
