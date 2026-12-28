import { KernelError } from '../../errors.js';
import { isLoopbackHostname } from '../service.js';

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Enforce HTTPS for remote IM endpoints; allow HTTP only on explicit loopback test endpoints.
 */
export function checkedAdapterBaseUrl(raw: string, allowInsecureLoopback: boolean): string {
  const parsed = new URL(raw);
  if (parsed.protocol === 'https:') return stripTrailingSlashes(raw);
  if (parsed.protocol === 'http:' && allowInsecureLoopback && isLoopbackHostname(parsed.hostname)) {
    return stripTrailingSlashes(raw);
  }
  throw new KernelError('im_adapter_insecure_url', { detail: parsed.protocol });
}
