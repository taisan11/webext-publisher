export class SetupCancelledError extends Error {
  constructor() {
    super('セットアップがキャンセルされました');
    this.name = 'SetupCancelledError';
  }
}

export interface TextPromptOptions {
  title: string;
  description?: string;
  initialValue?: string;
  currentValue?: string;
  secret?: boolean;
  required?: boolean;
  validate?: (value: string) => string | undefined | Promise<string | undefined>;
}

export interface SelectOption<T> {
  value: T;
  label: string;
  description?: string;
}

export interface SelectPromptOptions<T> {
  title: string;
  description?: string;
  options: SelectOption<T>[];
  initialIndex?: number;
}

export interface MultiSelectPromptOptions<T> {
  title: string;
  description?: string;
  options: SelectOption<T>[];
  initialSelected?: T[];
}

export interface Prompter {
  text(options: TextPromptOptions): Promise<string>;
  select<T>(options: SelectPromptOptions<T>): Promise<T>;
  multiSelect<T>(options: MultiSelectPromptOptions<T>): Promise<T[]>;
  close(): void;
}

export interface PrompterOptions {
  header?: string[];
  input?: typeof process.stdin;
  output?: typeof process.stdout;
}

type Key =
  | { type: 'up' | 'down' | 'left' | 'right' | 'enter' | 'backspace' | 'ctrl+c' | 'ctrl+u' | 'escape' }
  | { type: 'char'; value: string };

const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  red: '\x1b[31m',
};

function parseKeys(input: string): Key[] {
  const keys: Key[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i] as string;
    if (ch === '\x1b') {
      const rest = input.slice(i);
      if (rest.startsWith('\x1b[A') || rest.startsWith('\x1bOA')) {
        keys.push({ type: 'up' });
        i += 3;
        continue;
      }
      if (rest.startsWith('\x1b[B') || rest.startsWith('\x1bOB')) {
        keys.push({ type: 'down' });
        i += 3;
        continue;
      }
      if (rest.startsWith('\x1b[C') || rest.startsWith('\x1bOC')) {
        keys.push({ type: 'right' });
        i += 3;
        continue;
      }
      if (rest.startsWith('\x1b[D') || rest.startsWith('\x1bOD')) {
        keys.push({ type: 'left' });
        i += 3;
        continue;
      }
      const csi = /^\x1b\[[0-9;?]*[A-Za-z~]/.exec(rest);
      if (csi) {
        i += csi[0].length;
        continue;
      }
      const ss3 = /^\x1bO[A-Za-z]/.exec(rest);
      if (ss3) {
        i += ss3[0].length;
        continue;
      }
      keys.push({ type: 'escape' });
      i += 1;
      continue;
    }

    if (ch === '\r') {
      if (input[i + 1] === '\n') i += 1;
      keys.push({ type: 'enter' });
      i += 1;
      continue;
    }
    if (ch === '\n') {
      keys.push({ type: 'enter' });
      i += 1;
      continue;
    }
    if (ch === '\x7f' || ch === '\b') {
      keys.push({ type: 'backspace' });
      i += 1;
      continue;
    }
    if (ch === '\x15') {
      keys.push({ type: 'ctrl+u' });
      i += 1;
      continue;
    }
    if (ch === '\x03' || ch === '\x04') {
      keys.push({ type: 'ctrl+c' });
      i += 1;
      continue;
    }
    if (ch === '\t') {
      i += 1;
      continue;
    }
    if (ch < ' ') {
      i += 1;
      continue;
    }

    const codePoint = input.codePointAt(i);
    if (codePoint === undefined) break;
    const value = String.fromCodePoint(codePoint);
    keys.push({ type: 'char', value });
    i += value.length;
  }
  return keys;
}

function maskSecret(value: string): string {
  return '•'.repeat(Math.min([...value].length, 32));
}

class TtyPrompter implements Prompter {
  private readonly input: typeof process.stdin;
  private readonly output: typeof process.stdout;
  private readonly header: string[];
  private readonly queue: Key[] = [];
  private waiter: ((key: Key) => void) | undefined;
  private closed = false;

  constructor(options: PrompterOptions) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.header = options.header ?? [];

    this.output.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
    this.input.setRawMode(true);
    this.input.resume();
    this.input.setEncoding('utf8');
    this.input.on('data', this.handleData);
  }

  private readonly handleData = (chunk: string | Buffer): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (const key of parseKeys(text)) {
      if (this.waiter !== undefined) {
        const waiter = this.waiter;
        this.waiter = undefined;
        waiter(key);
      } else {
        this.queue.push(key);
      }
    }
  };

  private async nextKey(): Promise<Key> {
    const queued = this.queue.shift();
    if (queued !== undefined) {
      if (queued.type === 'ctrl+c') throw new SetupCancelledError();
      return queued;
    }
    return await new Promise<Key>((resolve, reject) => {
      this.waiter = (key) => {
        if (key.type === 'ctrl+c') reject(new SetupCancelledError());
        else resolve(key);
      };
    });
  }

  private write(chunk: string): void {
    this.output.write(chunk);
  }

  private render(lines: string[]): void {
    this.write(`${'\x1b[2J\x1b[H'}${lines.join('\n')}${ANSI.reset}`);
  }

  private frame(title: string, description: string | undefined, body: string[], footer?: string): string[] {
    const lines: string[] = [];
    for (const line of this.header) {
      lines.push(`${ANSI.cyan}${ANSI.bold}${line}${ANSI.reset}`);
    }
    if (this.header.length > 0) lines.push('');
    lines.push(`${ANSI.bold}${title}${ANSI.reset}`);
    if (description !== undefined && description !== '') {
      lines.push(`${ANSI.dim}${description}${ANSI.reset}`);
    }
    lines.push('');
    lines.push(...body);
    lines.push('');
    lines.push(
      `${ANSI.dim}${footer ?? '↑/↓ 移動  Enter 決定  Ctrl+C キャンセル'}${ANSI.reset}`,
    );
    return lines;
  }

  async text(options: TextPromptOptions): Promise<string> {
    const current = options.currentValue;
    const currentExists = current !== undefined && current.trim() !== '';
    let value = options.initialValue ?? '';
    let error: string | undefined;

    for (;;) {
      const body: string[] = [];
      if (currentExists) {
        const shownCurrent = options.secret ? maskSecret(current) : current;
        body.push(`${ANSI.dim}現在: ${shownCurrent}（空のままEnterで維持）${ANSI.reset}`);
        body.push('');
      }
      const shownValue = options.secret ? maskSecret(value) : value;
      body.push(`  ${ANSI.cyan}❯${ANSI.reset} ${shownValue}${ANSI.cyan}▌${ANSI.reset}`);
      const lines = this.frame(options.title, options.description, body);
      if (error !== undefined) {
        lines.splice(lines.length - 2, 0, `${ANSI.red}${error}${ANSI.reset}`);
      }
      this.render(lines);

      const key = await this.nextKey();
      if (key.type === 'enter') {
        const trimmed = value.trim();
        const effective = trimmed === '' && currentExists ? current : trimmed;
        if (effective.trim() === '' && options.required !== false) {
          error = '入力してください';
          continue;
        }
        if (options.validate !== undefined) {
          const message = await options.validate(effective);
          if (message !== undefined) {
            error = message;
            continue;
          }
        }
        return effective;
      }
      if (key.type === 'char') {
        value += key.value;
        error = undefined;
      } else if (key.type === 'backspace') {
        const chars = [...value];
        chars.pop();
        value = chars.join('');
        error = undefined;
      } else if (key.type === 'ctrl+u') {
        value = '';
        error = undefined;
      }
    }
  }

  async select<T>(options: SelectPromptOptions<T>): Promise<T> {
    const count = options.options.length;
    if (count === 0) throw new Error('選択肢がありません');
    let index = Math.min(Math.max(options.initialIndex ?? 0, 0), count - 1);

    for (;;) {
      const body = options.options.map((option, i) => {
        const cursor = i === index ? `${ANSI.cyan}❯${ANSI.reset}` : ' ';
        const label =
          i === index ? `${ANSI.bold}${ANSI.cyan}${option.label}${ANSI.reset}` : option.label;
        const description =
          option.description !== undefined && option.description !== ''
            ? ` ${ANSI.dim}${option.description}${ANSI.reset}`
            : '';
        return ` ${cursor} ${label}${description}`;
      });
      this.render(this.frame(options.title, options.description, body));

      const key = await this.nextKey();
      if (key.type === 'up' || (key.type === 'char' && key.value === 'k')) {
        index = (index - 1 + count) % count;
      } else if (key.type === 'down' || (key.type === 'char' && key.value === 'j')) {
        index = (index + 1) % count;
      } else if (key.type === 'enter') {
        return (options.options[index] as SelectOption<T>).value;
      }
    }
  }

  async multiSelect<T>(options: MultiSelectPromptOptions<T>): Promise<T[]> {
    const count = options.options.length;
    if (count === 0) throw new Error('選択肢がありません');
    const selected = new Set<T>(options.initialSelected ?? []);
    let index = 0;
    let error: string | undefined;

    for (;;) {
      const body = options.options.map((option, i) => {
        const cursor = i === index ? `${ANSI.cyan}❯${ANSI.reset}` : ' ';
        const checked = selected.has(option.value);
        const box = checked ? `${ANSI.green}[x]${ANSI.reset}` : `${ANSI.dim}[ ]${ANSI.reset}`;
        const label =
          i === index ? `${ANSI.bold}${ANSI.cyan}${option.label}${ANSI.reset}` : option.label;
        const description =
          option.description !== undefined && option.description !== ''
            ? ` ${ANSI.dim}${option.description}${ANSI.reset}`
            : '';
        return ` ${cursor} ${box} ${label}${description}`;
      });
      const lines = this.frame(
        options.title,
        options.description,
        body,
        '↑/↓ 移動  Space 選択/解除  a 全選択  Enter 決定  Ctrl+C キャンセル',
      );
      if (error !== undefined) {
        lines.splice(lines.length - 2, 0, `${ANSI.red}${error}${ANSI.reset}`);
      }
      this.render(lines);

      const key = await this.nextKey();
      if (key.type === 'up' || (key.type === 'char' && key.value === 'k')) {
        index = (index - 1 + count) % count;
      } else if (key.type === 'down' || (key.type === 'char' && key.value === 'j')) {
        index = (index + 1) % count;
      } else if (key.type === 'char' && key.value === ' ') {
        const value = (options.options[index] as SelectOption<T>).value;
        if (selected.has(value)) selected.delete(value);
        else selected.add(value);
        error = undefined;
      } else if (key.type === 'char' && (key.value === 'a' || key.value === 'A')) {
        if (selected.size === count) selected.clear();
        else for (const option of options.options) selected.add(option.value);
        error = undefined;
      } else if (key.type === 'enter') {
        if (selected.size === 0) {
          error = '1つ以上選択してください';
          continue;
        }
        return options.options
          .map((option) => option.value)
          .filter((value) => selected.has(value));
      }
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.removeListener('data', this.handleData);
    try {
      this.input.setRawMode(false);
    } catch {
      // ignore
    }
    this.input.pause();
    this.output.write('\x1b[0m\x1b[?25h\x1b[?1049l');
  }
}

interface LineWaiter {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
}

class LinePrompter implements Prompter {
  private readonly input: typeof process.stdin;
  private readonly output: typeof process.stdout;
  private readonly lines: string[] = [];
  private readonly waiters: LineWaiter[] = [];
  private buffer = '';
  private eof = false;
  private closed = false;

  constructor(options: PrompterOptions) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    for (const line of options.header ?? []) {
      this.output.write(`${line}\n`);
    }
    if ((options.header ?? []).length > 0) this.output.write('\n');
    this.input.resume();
    this.input.on('data', this.handleData);
    this.input.on('end', this.handleEnd);
  }

  private readonly handleData = (chunk: string | Buffer): void => {
    this.buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    for (;;) {
      const newlineIndex = this.buffer.indexOf('\n');
      if (newlineIndex === -1) break;
      let line = this.buffer.slice(0, newlineIndex);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.enqueueLine(line);
    }
  };

  private readonly handleEnd = (): void => {
    if (this.buffer.length > 0) {
      let line = this.buffer;
      this.buffer = '';
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.enqueueLine(line);
    }
    this.eof = true;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter.reject(new Error('入力が終了しました（setup を中断します）'));
    }
  };

  private enqueueLine(line: string): void {
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter.resolve(line);
    else this.lines.push(line);
  }

  private async ask(prompt: string): Promise<string> {
    this.output.write(prompt);
    let line: string;
    if (this.lines.length > 0) {
      line = this.lines.shift() as string;
    } else if (this.eof) {
      throw new Error('入力が終了しました（setup を中断します）');
    } else {
      line = await new Promise<string>((resolve, reject) => {
        this.waiters.push({ resolve, reject });
      });
    }
    return line.trim();
  }

  private writeLine(text: string): void {
    this.output.write(`${text}\n`);
  }

  async text(options: TextPromptOptions): Promise<string> {
    const current = options.currentValue;
    const currentExists = current !== undefined && current.trim() !== '';
    const defaultValue = options.initialValue ?? (currentExists ? current : undefined);
    for (;;) {
      if (options.description !== undefined && options.description !== '') {
        this.writeLine(options.description);
      }
      if (currentExists) {
        const shown = options.secret ? maskSecret(current) : current;
        this.writeLine(`現在: ${shown}（空のままEnterで維持）`);
      }
      const fallbackHint =
        defaultValue !== undefined && defaultValue !== ''
          ? options.secret
            ? ' [Enterで現在の値]'
            : ` [Enterで ${defaultValue}]`
          : '';
      const answer = await this.ask(`${options.title}${fallbackHint}: `);
      const effective =
        answer === '' ? (defaultValue ?? '').trim() : answer;
      if (effective === '' && options.required !== false) {
        this.writeLine('入力してください');
        continue;
      }
      if (options.validate !== undefined) {
        const message = await options.validate(effective);
        if (message !== undefined) {
          this.writeLine(message);
          continue;
        }
      }
      return effective;
    }
  }

  async select<T>(options: SelectPromptOptions<T>): Promise<T> {
    const count = options.options.length;
    if (count === 0) throw new Error('選択肢がありません');
    const initialIndex = Math.min(Math.max(options.initialIndex ?? 0, 0), count - 1);
    for (;;) {
      this.writeLine(options.title);
      if (options.description !== undefined && options.description !== '') {
        this.writeLine(options.description);
      }
      options.options.forEach((option, i) => {
        const marker = i === initialIndex ? '*' : ' ';
        const description =
          option.description !== undefined && option.description !== ''
            ? ` - ${option.description}`
            : '';
        this.writeLine(` ${marker} ${i + 1}) ${option.label}${description}`);
      });
      const answer = await this.ask(`番号を選択 [${initialIndex + 1}]: `);
      if (answer === '') {
        return (options.options[initialIndex] as SelectOption<T>).value;
      }
      const parsed = Number.parseInt(answer, 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= count) {
        return (options.options[parsed - 1] as SelectOption<T>).value;
      }
      this.writeLine(`1〜${count} の番号を入力してください`);
    }
  }

  async multiSelect<T>(options: MultiSelectPromptOptions<T>): Promise<T[]> {
    const count = options.options.length;
    if (count === 0) throw new Error('選択肢がありません');
    const initialSelected = new Set<T>(options.initialSelected ?? []);
    for (;;) {
      this.writeLine(options.title);
      if (options.description !== undefined && options.description !== '') {
        this.writeLine(options.description);
      }
      options.options.forEach((option, i) => {
        const box = initialSelected.has(option.value) ? '[x]' : '[ ]';
        const description =
          option.description !== undefined && option.description !== ''
            ? ` - ${option.description}`
            : '';
        this.writeLine(` ${box} ${i + 1}) ${option.label}${description}`);
      });
      const defaultNumbers = options.options
        .map((option, i) => (initialSelected.has(option.value) ? String(i + 1) : undefined))
        .filter((value): value is string => value !== undefined)
        .join(',');
      const answer = await this.ask(
        `番号をカンマ区切りで選択${defaultNumbers !== '' ? ` [${defaultNumbers}]` : ''}: `,
      );
      if (answer === '') {
        const selected = options.options
          .map((option) => option.value)
          .filter((value) => initialSelected.has(value));
        if (selected.length === 0) {
          this.writeLine('1つ以上選択してください');
          continue;
        }
        return selected;
      }
      const tokens = answer.split(/[\s,]+/).filter((token) => token !== '');
      const chosen = new Set<number>();
      let valid = true;
      for (const token of tokens) {
        const parsed = Number.parseInt(token, 10);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > count) {
          this.writeLine(`1〜${count} の番号を入力してください`);
          valid = false;
          break;
        }
        chosen.add(parsed - 1);
      }
      if (!valid) continue;
      if (chosen.size === 0) {
        this.writeLine('1つ以上選択してください');
        continue;
      }
      return [...chosen]
        .sort((a, b) => a - b)
        .map((index) => (options.options[index] as SelectOption<T>).value);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.removeListener('data', this.handleData);
    this.input.removeListener('end', this.handleEnd);
    this.input.pause();
  }
}

export function createPrompter(options: PrompterOptions = {}): Prompter {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  if (input.isTTY === true && output.isTTY === true) {
    return new TtyPrompter({ ...options, input, output });
  }
  return new LinePrompter({ ...options, input, output });
}
