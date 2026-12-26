// 系统提示由静态段、分界标记、动态片段和尾部追加依次组成。
// `replace` 替换分界标记前的静态段；`append` 在完整提示末尾追加文本。
// 空段不产生额外空行。分界标记始终保留，以便不同执行复用相同静态前缀并命中模型缓存。
import { createHash } from 'node:crypto';
import { KernelError } from './error.js';

export const PROMPT_BOUNDARY = '--- ligule: dynamic context below ---';

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Split rendered system prompt at `PROMPT_BOUNDARY`, keeping dynamic tail out of the static cache prefix. */
export function staticSystemPrefixOf(renderedSystem: string): string {
  const index = renderedSystem.indexOf(PROMPT_BOUNDARY);
  return index >= 0 ? renderedSystem.slice(0, index).trimEnd() : renderedSystem;
}

/** Compute deterministic SHA-256 digests for the static system prefix and tool manifest. */
export function prefixDigestOf(
  staticPrefix: string,
  tools: readonly unknown[] = [],
): { readonly prefixHash: string; readonly toolsHash: string; readonly combinedHash: string } {
  const prefixHash = createHash('sha256').update(staticPrefix).digest('hex');
  const toolsHash = createHash('sha256').update(canonicalJson(tools)).digest('hex');
  const combinedHash = createHash('sha256').update(`${prefixHash}\n${toolsHash}`).digest('hex');
  return { prefixHash, toolsHash, combinedHash };
}

export interface PromptFragment {
  readonly name: string;
  readonly anchor: number;
  readonly text: string;
  readonly maxBytes: number;
}

export interface PromptAssemblyOptions {
  readonly static?: string;
  readonly replace?: string;
  readonly append?: string;
}

export interface PromptAssembly {
  readonly staticPrefix: string;
  fragment(definition: PromptFragment): () => void;
  render(): string;
  measure(): {
    readonly systemPrefixBytes: number;
    readonly projectGuideBytes: number;
    readonly dynamicFragmentBytes: number;
    readonly systemSuffixBytes: number;
    readonly renderedSystemBytes: number;
    readonly truncatedFragments: number;
  };
}

// 动态片段超限时添加可见截断标记；标记本身也计入字节预算。
// 预算不足以容纳标记时仍返回标记，说明配置预算过小。
function cap(text: string, maxBytes: number, name: string): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  const note = `\n[prompt fragment ${JSON.stringify(name)} truncated to fit ${maxBytes} bytes]`;
  const budget = maxBytes - Buffer.byteLength(note, 'utf8');
  if (budget <= 0) return note.slice(1);
  let kept = bytes.subarray(0, budget).toString('utf8');
  while (Buffer.byteLength(kept, 'utf8') > budget) kept = kept.slice(0, -1);
  return kept + note;
}

export function createPromptAssembly(options: PromptAssemblyOptions = {}): PromptAssembly {
  const fragments: PromptFragment[] = [];
  return {
    // 静态前缀保持稳定；同一装配器的重复渲染返回相同内容。
    get staticPrefix() {
      return options.replace ?? options.static ?? '';
    },
    fragment(definition) {
      if (!Number.isFinite(definition?.anchor)) throw new KernelError('prompt_fragment_anchor_required');
      if (typeof definition.name !== 'string' || definition.name === '') throw new KernelError('prompt_fragment_name_required');
      if (typeof definition.text !== 'string') throw new KernelError('prompt_fragment_text_required');
      if (!(definition.maxBytes >= 1)) throw new KernelError('prompt_fragment_max_bytes_required');
      fragments.push(definition);
      return () => {
        const index = fragments.indexOf(definition);
        if (index >= 0) fragments.splice(index, 1);
      };
    },
    render() {
      const dynamic = fragments
        .slice()
        .sort((left, right) => left.anchor - right.anchor || left.name.localeCompare(right.name))
        .map((fragment) => cap(fragment.text, fragment.maxBytes, fragment.name))
        .join('\n\n');
      // 按固定顺序组合各段，并忽略空段。
      return [this.staticPrefix, PROMPT_BOUNDARY, dynamic, options.append ?? ''].filter((part) => part !== '').join('\n\n');
    },
    measure() {
      const ordered = fragments.slice().sort((left, right) => left.anchor - right.anchor || left.name.localeCompare(right.name));
      const rendered = ordered.map((fragment) => ({
        name: fragment.name,
        bytes: Buffer.byteLength(cap(fragment.text, fragment.maxBytes, fragment.name), 'utf8'),
        truncated: Buffer.byteLength(fragment.text, 'utf8') > fragment.maxBytes,
      }));
      return {
        systemPrefixBytes: Buffer.byteLength(this.staticPrefix, 'utf8'),
        projectGuideBytes: rendered.filter((fragment) => fragment.name === 'instructions').reduce((sum, fragment) => sum + fragment.bytes, 0),
        dynamicFragmentBytes: rendered.filter((fragment) => fragment.name !== 'instructions').reduce((sum, fragment) => sum + fragment.bytes, 0),
        systemSuffixBytes: Buffer.byteLength(options.append ?? '', 'utf8'),
        renderedSystemBytes: Buffer.byteLength(this.render(), 'utf8'),
        truncatedFragments: rendered.filter((fragment) => fragment.truncated).length,
      };
    },
  };
}
