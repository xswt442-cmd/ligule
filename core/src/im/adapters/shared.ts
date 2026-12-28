import { KernelError } from '../../errors.js';
import { isLoopbackHostname } from '../service.js';

/**
 * Enforce HTTPS for remote IM endpoints; allow HTTP only on explicit loopback test endpoints.
 */
export function checkedAdapterBaseUrl(raw: string, allowInsecureLoopback: boolean): string {
  const parsed = new URL(raw);
  if (parsed.protocol === 'https:') return raw.replace(/\/+$/, '');
  if (parsed.protocol === 'http:' && allowInsecureLoopback && isLoopbackHostname(parsed.hostname)) {
    return raw.replace(/\/+$/, '');
  }
  throw new KernelError('im_adapter_insecure_url', { detail: parsed.protocol });
}
