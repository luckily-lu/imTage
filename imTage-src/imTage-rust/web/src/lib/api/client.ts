import { hasDesktopIpc } from '@/lib/ipc'
import { randomKey } from '@/lib/utils'

export class ApiError extends Error {
  status: number
  code?: string

  constructor(message: string, status = 0, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

async function readJson<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(path, { cache: 'no-store', ...options })
  const result = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new ApiError(result?.error || '图库服务暂时不可用', response.status)
  }
  return result as T
}

export async function apiJson<T>(path: string, options?: RequestInit): Promise<T> {
  const signal = options?.signal
  if (signal && hasDesktopIpc() && /^\/v1\/(photos(?:\/count)?|tags)\?/.test(path)) {
    if (signal.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const id = randomKey()
    const cancel = () => {
      fetch('/v1/query/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestId: id }),
      }).catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      return await readJson<T>(`${path}&requestId=${id}`, options)
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
  return readJson<T>(path, options)
}

export async function apiPost<T>(
  path: string,
  body: Record<string, unknown> = {},
  options?: { signal?: AbortSignal; idempotencyKey?: string; retryOn5xx?: boolean }
): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (options?.idempotencyKey) {
    headers['Idempotency-Key'] = options.idempotencyKey
  }
  const req: RequestInit = {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: options?.signal,
  }
  try {
    return await apiJson<T>(path, req)
  } catch (err) {
    if (options?.retryOn5xx && err instanceof ApiError && err.status >= 500) {
      return await apiJson<T>(path, req)
    }
    throw err
  }
}

export function buildEndpoint(base: string, params: Record<string, string | number | boolean | undefined | null>): string {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') {
      qs.set(k, String(v))
    }
  }
  const str = qs.toString()
  return str ? `${base}?${str}` : base
}
