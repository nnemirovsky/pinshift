// A stand-in for codecast's mod SDK in tests. JSX becomes plain { t, p, c } trees, the shape the
// real SDK produces, so a test can read what a hook drew and press its buttons.

export interface Tree {
  t: string;
  p?: Record<string, any>;
  c?: unknown[];
}

function flatten(list: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const item of list) {
    if (Array.isArray(item)) out.push(...flatten(item));
    else if (item !== undefined && item !== null && item !== false && item !== true) out.push(item);
  }
  return out;
}

export function h(type: string | ((props: Record<string, unknown>) => unknown), props: Record<string, unknown> | null, ...children: unknown[]): unknown {
  const p = { ...(props ?? {}) };
  const kids = flatten(children);
  if (typeof type === 'function') return type({ ...p, children: kids });
  if (type === 'Fragment') return kids;
  const out: Tree = { t: type };
  if (Object.keys(p).length) out.p = p;
  if (kids.length) out.c = kids;
  return out;
}

export const Fragment = 'Fragment';
export const Box = 'Box';
export const Row = 'Row';
export const Column = 'Column';
export const Grid = 'Grid';
export const Card = 'Card';
export const Text = 'Text';
export const Heading = 'Heading';
export const Button = 'Button';
export const Input = 'Input';
export const TextArea = 'TextArea';
export const Select = 'Select';
export const Toggle = 'Toggle';
export const Table = 'Table';
export const Tabs = 'Tabs';
export const Tab = 'Tab';
export const Badge = 'Badge';
export const Ref = 'Ref';
export const Chart = 'Chart';
export const Markdown = 'Markdown';
export const Canvas = 'Canvas';
export const Code = 'Code';
export const Progress = 'Progress';
export const Divider = 'Divider';
export const Spacer = 'Spacer';
export const Icon = 'Icon';
export const Link = 'Link';
export const Image = 'Image';
export const Kbd = 'Kbd';
export const Stat = 'Stat';
export const Empty = 'Empty';
export const List = 'List';
export const Item = 'Item';
export const Time = 'Time';
export const Avatar = 'Avatar';
export const Sparkline = 'Sparkline';
