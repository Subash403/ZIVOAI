/**
 * Validates an optional post-login redirect target for customer authentication flows.
 * Defaults to the homepage ('/') when no safe intentional internal return path is supplied.
 */
export function resolveSafeCustomerRedirect(
  rawFrom?: string | null,
  fallback = '/'
): string {
  if (!rawFrom || typeof rawFrom !== 'string') {
    return fallback;
  }

  const trimmed = rawFrom.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    /[\r\n]/.test(trimmed)
  ) {
    return fallback;
  }

  // Extract pathname portion without query/hash for safety checks
  const pathname = trimmed.split(/[?#]/)[0];

  // Prevent auth redirect loops, API endpoint redirects, and customer -> admin bounces
  if (
    pathname === '/login' ||
    pathname === '/register' ||
    pathname === '/admin' ||
    pathname.startsWith('/admin/') ||
    pathname.startsWith('/api/')
  ) {
    return fallback;
  }

  return trimmed;
}
