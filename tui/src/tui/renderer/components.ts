/**
 * Minimal terminal component primitives backed by the differential renderer.
 */
import { wrapAnsiText } from './screen.js';

export interface Component {
  render(width: number): string[];
  handleInput?(data: string): boolean;
  invalidate?(): void;
}

export function createTextComponent(text: string): Component {
  return {
    render(width: number): string[] {
      return wrapAnsiText(text, width);
    },
  };
}

export function createVStackComponent(children: readonly Component[]): Component {
  return {
    render(width: number): string[] {
      const lines: string[] = [];
      for (const child of children) {
        lines.push(...child.render(width));
      }
      return lines;
    },
    invalidate(): void {
      for (const child of children) child.invalidate?.();
    },
  };
}

export function createSelectListComponent(items: readonly string[], selectedIndex: number): Component {
  return {
    render(width: number): string[] {
      return items.flatMap((item, idx) => {
        const prefix = idx === selectedIndex ? '> ' : '  ';
        return wrapAnsiText(`${prefix}${item}`, width);
      });
    },
  };
}

export function createScrollViewComponent(lines: readonly string[], offset: number, height: number): Component {
  return {
    render(width: number): string[] {
      const start = Math.max(0, Math.min(offset, Math.max(0, lines.length - height)));
      return lines.slice(start, start + height).flatMap((line) => wrapAnsiText(line, width));
    },
  };
}
