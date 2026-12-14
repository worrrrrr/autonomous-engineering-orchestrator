export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isApiError(value: unknown): value is ApiError {
  return value instanceof ApiError;
}

export function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return 'Something went wrong.';
}

/** Human friendly text for a failed API call, including validation details when present. */
export function detailedErrorMessage(error: unknown): string {
  if (!(error instanceof ApiError)) return errorMessage(error);
  const lines: string[] = [error.message];
  const details = error.details;
  if (Array.isArray(details)) {
    for (const item of details.slice(0, 8)) {
      if (typeof item === 'string') lines.push(`• ${item}`);
      else if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>;
        const path = typeof rec.path === 'string' ? rec.path : '';
        const message = typeof rec.message === 'string' ? rec.message : JSON.stringify(rec);
        lines.push(path ? `• ${path}: ${message}` : `• ${message}`);
      }
    }
  } else if (details && typeof details === 'object') {
    const rec = details as Record<string, unknown>;
    const nested = rec.errors;
    if (Array.isArray(nested)) {
      for (const item of nested.slice(0, 8)) {
        if (typeof item === 'string') lines.push(`• ${item}`);
        else if (item && typeof item === 'object') {
          const r = item as Record<string, unknown>;
          const path = typeof r.path === 'string' ? r.path : '';
          const message = typeof r.message === 'string' ? r.message : JSON.stringify(r);
          lines.push(path ? `• ${path}: ${message}` : `• ${message}`);
        }
      }
    } else if (typeof rec.message === 'string') {
      lines.push(`• ${rec.message}`);
    }
  }
  return lines.join('\n');
}
