/**
 * Lightweight zero-dependency component/hook runtime driving `createTerminalRenderer`.
 * Replaces React and Ink in `@ligule/tui` while keeping component composition ergonomic.
 */
import { createInputParser } from './input.js';
import { createTerminalRenderer, wrapAnsiText } from './screen.js';

export interface Key {
  readonly upArrow: boolean;
  readonly downArrow: boolean;
  readonly leftArrow: boolean;
  readonly rightArrow: boolean;
  readonly pageDown: boolean;
  readonly pageUp: boolean;
  readonly home: boolean;
  readonly end: boolean;
  readonly return: boolean;
  readonly escape: boolean;
  readonly ctrl: boolean;
  readonly shift: boolean;
  readonly tab: boolean;
  readonly backspace: boolean;
  readonly delete: boolean;
  readonly meta: boolean;
}

export type InputHandler = (input: string, key: Key) => void;
export type PasteHandler = (text: string) => void;

export type NodeChild = VNode | string | number | boolean | null | undefined | readonly NodeChild[];
export type ReactNode = NodeChild;
export type SetStateAction<T> = T | ((prev: T) => T);
export type Dispatch<A> = (action: A) => void;

export interface VNode {
  readonly type: string | symbol | ((props: never) => NodeChild);
  readonly props: Record<string, unknown>;
}

export type ReactElement = VNode;
export interface MutableRefObject<T> {
  current: T;
}
export interface RefObject<T> {
  readonly current: T;
}
export type DependencyList = readonly unknown[];

export const Fragment: symbol = Symbol('ligule.tui.Fragment');
export const Box: symbol = Symbol('ligule.tui.Box');
export const Text: symbol = Symbol('ligule.tui.Text');

export interface StaticProps<T = unknown> {
  readonly items: readonly T[];
  readonly children: (item: T, index: number) => NodeChild;
  readonly style?: Record<string, unknown>;
}

export function Static<T>(_props: StaticProps<T>): NodeChild {
  return null;
}

export function createElement<P extends object>(
  type: (props: P) => NodeChild,
  props?: (P & { key?: string | number | null }) | null,
  ...children: NodeChild[]
): VNode;
export function createElement(
  type: string | symbol,
  props?: Record<string, unknown> | null,
  ...children: NodeChild[]
): VNode;
export function createElement(
  type: VNode['type'],
  props?: Record<string, unknown> | null,
  ...children: NodeChild[]
): VNode {
  const nextProps: Record<string, unknown> = { ...(props ?? {}) };
  if (children.length === 1) nextProps.children = children[0];
  else if (children.length > 1) nextProps.children = children;
  return { type, props: nextProps };
}

interface HookState {
  value: unknown;
  deps?: DependencyList;
  cleanup?: () => void;
}

interface FiberRuntime {
  hooks: HookState[];
  cursor: number;
  pendingEffects: Array<() => void>;
  scheduleRender: () => void;
  exit: (error?: unknown) => void;
  staticLines: string[];
  staticKeys: Set<string>;
  inputHandlers: Set<InputHandler>;
  pasteHandlers: Set<PasteHandler>;
}

let activeRuntime: FiberRuntime | null = null;

function requireRuntime(name: string): FiberRuntime {
  if (activeRuntime === null) {
    throw new Error(`${name} must be called during a TUI component render`);
  }
  return activeRuntime;
}

function depsEqual(a: DependencyList | undefined, b: DependencyList | undefined): boolean {
  if (a === undefined || b === undefined || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

export function useState<T>(initial: T | (() => T)): [T, Dispatch<SetStateAction<T>>];
export function useState<T = undefined>(): [T | undefined, Dispatch<SetStateAction<T | undefined>>];
export function useState<T>(initial?: T | (() => T)): [T | undefined, Dispatch<SetStateAction<T | undefined>>] {
  const rt = requireRuntime('useState');
  const idx = rt.cursor++;
  if (idx >= rt.hooks.length) {
    rt.hooks.push({ value: typeof initial === 'function' ? (initial as () => T)() : initial });
  }
  const slot = rt.hooks[idx]!;
  const setState: Dispatch<SetStateAction<T | undefined>> = (next) => {
    const prev = slot.value as T | undefined;
    const resolved = typeof next === 'function' ? (next as (p: T | undefined) => T | undefined)(prev) : next;
    if (!Object.is(prev, resolved)) {
      slot.value = resolved;
      rt.scheduleRender();
    }
  };
  return [slot.value as T | undefined, setState];
}

export function useRef<T>(initial: T): MutableRefObject<T> {
  const rt = requireRuntime('useRef');
  const idx = rt.cursor++;
  if (idx >= rt.hooks.length) {
    rt.hooks.push({ value: { current: initial } });
  }
  return rt.hooks[idx]!.value as MutableRefObject<T>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function useCallback<T extends (...args: any[]) => any>(fn: T, deps: DependencyList): T {
  const rt = requireRuntime('useCallback');
  const idx = rt.cursor++;
  if (idx >= rt.hooks.length || !depsEqual(rt.hooks[idx]!.deps, deps)) {
    rt.hooks[idx] = { value: fn, deps };
  }
  return rt.hooks[idx]!.value as T;
}

export function useMemo<T>(factory: () => T, deps: DependencyList): T {
  const rt = requireRuntime('useMemo');
  const idx = rt.cursor++;
  if (idx >= rt.hooks.length || !depsEqual(rt.hooks[idx]!.deps, deps)) {
    rt.hooks[idx] = { value: factory(), deps };
  }
  return rt.hooks[idx]!.value as T;
}

export function useEffect(effect: () => void | (() => void), deps?: DependencyList): void {
  const rt = requireRuntime('useEffect');
  const idx = rt.cursor++;
  const prev = rt.hooks[idx];
  const shouldRun = prev === undefined || deps === undefined || !depsEqual(prev.deps, deps);
  if (shouldRun) {
    const slot: HookState = { value: null, deps, cleanup: prev?.cleanup };
    rt.hooks[idx] = slot;
    rt.pendingEffects.push(() => {
      slot.cleanup?.();
      const cleanup = effect();
      slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    });
  }
}

export function useLayoutEffect(effect: () => void | (() => void), deps?: DependencyList): void {
  useEffect(effect, deps);
}

export function useApp(): {
  exit: (error?: unknown) => void;
  suspendTerminal: <T>(fn: () => T) => T;
} {
  const rt = requireRuntime('useApp');
  return {
    exit: rt.exit,
    suspendTerminal: <T>(fn: () => T): T => fn(),
  };
}

export function useInput(handler: InputHandler, options?: { readonly isActive?: boolean }): void {
  const rt = requireRuntime('useInput');
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const active = options?.isActive ?? true;
  useEffect(() => {
    if (!active) return;
    const listener: InputHandler = (input, key) => handlerRef.current(input, key);
    rt.inputHandlers.add(listener);
    return () => { rt.inputHandlers.delete(listener); };
  }, [active]);
}

export function usePaste(handler: PasteHandler, options?: { readonly isActive?: boolean }): void {
  const rt = requireRuntime('usePaste');
  const handlerRef = useRef(handler);
  handlerRef.current = handler;
  const active = options?.isActive ?? true;
  useEffect(() => {
    if (!active) return;
    const listener: PasteHandler = (text) => handlerRef.current(text);
    rt.pasteHandlers.add(listener);
    return () => { rt.pasteHandlers.delete(listener); };
  }, [active]);
}

function renderNodeToLines(node: NodeChild, width: number, rt: FiberRuntime): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') {
    return wrapAnsiText(String(node), width);
  }
  if (Array.isArray(node)) {
    const lines: string[] = [];
    for (const child of node) {
      lines.push(...renderNodeToLines(child, width, rt));
    }
    return lines;
  }

  const vnode = node as VNode;
  if (vnode.type === Static) {
    const items = Array.isArray(vnode.props.items) ? vnode.props.items : [];
    const renderItem = vnode.props.children as ((item: unknown, index: number) => NodeChild) | undefined;
    if (typeof renderItem === 'function') {
      items.forEach((item, index) => {
        const key = (typeof item === 'object' && item !== null && 'id' in item)
          ? String((item as { id: unknown }).id)
          : String(index);
        if (rt.staticKeys.has(key)) return;
        rt.staticKeys.add(key);
        rt.staticLines.push(...renderNodeToLines(renderItem(item, index), width, rt));
      });
    }
    return [];
  }
  if (typeof vnode.type === 'function') {
    return renderNodeToLines((vnode.type as (props: Record<string, unknown>) => NodeChild)(vnode.props), width, rt);
  }
  if (vnode.type === Fragment) {
    return renderNodeToLines(vnode.props.children as NodeChild, width, rt);
  }
  if (vnode.type === Text) {
    return renderNodeToLines(vnode.props.children as NodeChild, width, rt);
  }
  if (vnode.type === Box) {
    const flexDirection = vnode.props.flexDirection === 'row' ? 'row' : 'column';
    const rawChildren = Array.isArray(vnode.props.children) ? vnode.props.children : [vnode.props.children];
    if (flexDirection === 'row') {
      const parts = rawChildren.map((child) => renderNodeToLines(child, width, rt).join(' ')).filter((p) => p !== '');
      return parts.length === 0 ? [] : wrapAnsiText(parts.join(' '), width);
    }
    const lines: string[] = [];
    for (const child of rawChildren) {
      lines.push(...renderNodeToLines(child, width, rt));
    }
    return lines;
  }
  return [];
}

export interface RenderOptions {
  readonly stdout?: NodeJS.WriteStream;
  readonly stdin?: NodeJS.ReadStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly exitOnCtrlC?: boolean;
  readonly interactive?: boolean;
  readonly alternateScreen?: boolean;
  readonly patchConsole?: boolean;
}

export interface RenderInstance {
  waitUntilExit(): Promise<void>;
  waitUntilRenderFlush(): Promise<void>;
  unmount(): void;
  rerender(nextElement: VNode): void;
}

export function render(rootElement: VNode, options: RenderOptions = {}): RenderInstance {
  const stdout = options.stdout ?? process.stdout;
  const renderer = createTerminalRenderer({
    stdout,
    alternateScreen: options.alternateScreen ?? false,
    bracketedPaste: true,
  });

  let currentElement = rootElement;
  let unmounted = false;
  let scheduled = false;
  let resolveExit!: () => void;
  let rejectExit!: (error: unknown) => void;
  const exitPromise = new Promise<void>((res, rej) => {
    resolveExit = res;
    rejectExit = rej;
  });

  const doRender = (): void => {
    if (unmounted) return;
    scheduled = false;
    rt.cursor = 0;
    rt.pendingEffects = [];
    rt.staticLines = [];
    const width = Math.max(20, stdout.columns ?? 80);
    const prevActive = activeRuntime;
    activeRuntime = rt;
    let lines: string[];
    try {
      lines = renderNodeToLines(currentElement, width, rt);
    } finally {
      activeRuntime = prevActive;
    }
    if (rt.staticLines.length > 0) {
      renderer.writeStatic(rt.staticLines);
      renderer.reset();
    }
    renderer.renderFrame(lines);
    const effects = rt.pendingEffects;
    rt.pendingEffects = [];
    for (const effect of effects) {
      effect();
    }
  };

  const stdin = options.stdin;
  const parser = createInputParser();
  const onData = (chunk: Buffer | string): void => {
    const events = parser.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    for (const evt of events) {
      if (evt.kind === 'paste') {
        for (const handler of rt.pasteHandlers) handler(evt.text);
      } else {
        const key: Key = {
          upArrow: evt.key === 'up',
          downArrow: evt.key === 'down',
          leftArrow: evt.key === 'left',
          rightArrow: evt.key === 'right',
          pageDown: evt.key === 'pagedown',
          pageUp: evt.key === 'pageup',
          home: evt.key === 'home',
          end: evt.key === 'end',
          return: evt.key === 'return',
          escape: evt.key === 'escape',
          ctrl: evt.ctrl,
          shift: evt.shift,
          tab: evt.key === 'tab',
          backspace: evt.key === 'backspace',
          delete: evt.key === 'delete',
          meta: evt.meta,
        };
        for (const handler of rt.inputHandlers) handler(evt.text, key);
      }
    }
  };
  if (stdin !== undefined) {
    if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(true);
    }
    stdin.on('data', onData);
  }

  const cleanup = (error?: unknown): void => {
    if (unmounted) return;
    unmounted = true;
    if (stdin !== undefined) {
      stdin.removeListener('data', onData);
      if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
        stdin.setRawMode(false);
      }
    }
    for (const hook of rt.hooks) {
      hook.cleanup?.();
    }
    renderer.leave();
    if (error !== undefined) rejectExit(error);
    else resolveExit();
  };

  const rt: FiberRuntime = {
    hooks: [],
    cursor: 0,
    pendingEffects: [],
    staticLines: [],
    staticKeys: new Set<string>(),
    inputHandlers: new Set<InputHandler>(),
    pasteHandlers: new Set<PasteHandler>(),
    scheduleRender: () => {
      if (unmounted || scheduled) return;
      scheduled = true;
      queueMicrotask(doRender);
    },
    exit: (error?: unknown) => cleanup(error),
  };

  renderer.enter();
  doRender();

  return {
    waitUntilExit: () => exitPromise,
    waitUntilRenderFlush: () => new Promise<void>((resolveFlush) => { queueMicrotask(resolveFlush); }),
    unmount: () => cleanup(),
    rerender: (nextElement: VNode) => {
      currentElement = nextElement;
      doRender();
    },
  };
}
