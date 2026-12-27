import type {AttachmentLimits, FileInfo, Upload} from '../../src/contracts/index.ts';
import {messageFor} from '../api.ts';
import {$} from '../dom.ts';

type Attached = Upload & {url: string | null; size: number};

const imageExt = /\.(png|jpe?g|webp)$/i;

function read(file: File): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === 'string'
        ? resolve(reader.result.split(',')[1])
        : reject(Error('添付を読み込めませんでした。'));
    reader.onerror = () => reject(Error('添付を読み込めませんでした'));
    reader.readAsDataURL(file);
  });
}

export class MissionFiles {
  readonly change: () => void;
  items: Attached[];
  recorded: FileInfo[];
  ticket: number;
  busy: boolean;
  limits?: AttachmentLimits;

  constructor(change: () => void) {
    this.change = change;
    this.items = [];
    this.recorded = [];
    this.ticket = 0;
    this.busy = false;
    const setup = document.querySelector<HTMLElement>('.setup');
    if (!setup) throw Error('命題の入力欄がありません。');
    $('attach').onclick = () => $('files').click();
    const input = $('files');
    input.onchange = () => {
      if (input.files) this.add([...input.files]);
      input.value = '';
    };
    $('mission').onpaste = e => {
      if (!e.clipboardData?.files.length) return;
      e.preventDefault();
      this.add([...e.clipboardData.files]);
    };
    setup.ondragover = e => {
      if (!e.dataTransfer?.types.includes('Files')) return;
      e.preventDefault();
      if (!$('attach').disabled) setup.classList.add('dragging');
    };
    setup.ondragleave = e => {
      if (!(e.relatedTarget instanceof Node) || !setup.contains(e.relatedTarget)) setup.classList.remove('dragging');
    };
    setup.ondrop = e => {
      setup.classList.remove('dragging');
      if (!e.dataTransfer?.files.length) return;
      e.preventDefault();
      this.add([...e.dataTransfer.files]);
    };
  }

  configure(limits: AttachmentLimits) {
    this.limits = limits;
    $('files').accept = limits.extensions.map(ext => '.' + ext).join(',');
    $('attach').title =
      '画像、PDF、UTF-8 テキストを選択、ドロップ、または貼り付けできます。5件、合計8 MiBまでです。テキストは合計64 KiB、表2件の場合は各64 KiBまでです。';
  }

  get files() {
    return this.items.map(({name, data}) => ({name, data}));
  }

  clear() {
    this.ticket++;
    this.busy = false;
    for (const item of this.items) if (item.url) URL.revokeObjectURL(item.url);
    this.items = [];
    this.recorded = [];
    $('fileError').textContent = '';
    this.render();
  }

  showHistory(metadata: FileInfo[]) {
    if (JSON.stringify(this.recorded) === JSON.stringify(metadata)) return;
    this.recorded = metadata;
    this.render();
  }

  async add(files: File[]) {
    if (this.busy || !files.length || $('attach').disabled || !this.limits) return;
    const {count, bytes, textBytes, extensions} = this.limits;
    const combined = [...this.items, ...files];
    const pair = combined.length === 2 && combined.every(f => /\.(csv|tsv|jsonl?)$/i.test(f.name));
    const invalid = files.some(
      f => !f.size || /^\.env(?:\.|$)/i.test(f.name) || !extensions.includes(f.name.split('.').pop()!.toLowerCase())
    );
    const total = (items: {size: number}[]) => items.reduce((sum, item) => sum + item.size, 0);
    const problem = invalid
      ? 'PNG・JPEG・WebP、PDF、または空でない UTF-8 テキストを指定してください。'
      : combined.length > count || total(combined) > bytes
        ? '添付は5件・合計8 MiBまでです。'
        : (pair
              ? Math.max(...combined.map(f => f.size))
              : total(combined.filter(f => !imageExt.test(f.name) && !/\.pdf$/i.test(f.name)))) > textBytes
          ? 'テキストは合計64 KiBまでです。表2件の場合は各64 KiBまでです。'
          : '';
    $('fileError').textContent = problem;
    if (problem) return;
    const ticket = ++this.ticket;
    this.busy = true;
    this.change();
    try {
      const data = await Promise.all(files.map(read));
      if (ticket !== this.ticket) return;
      for (const [i, file] of files.entries()) {
        this.items.push({
          name: file.name,
          size: file.size,
          data: data[i],
          url: imageExt.test(file.name) ? URL.createObjectURL(file) : null
        });
      }
      this.render();
    } catch (e) {
      if (ticket === this.ticket) $('fileError').textContent = messageFor(e);
    } finally {
      if (ticket === this.ticket) {
        this.busy = false;
        this.change();
      }
    }
  }

  render() {
    const list = $('attachments');
    list.replaceChildren();
    const history = this.recorded.length > 0;
    for (const item of history ? this.recorded : this.items) {
      const chip = document.createElement('div');
      chip.className = 'file-chip';
      if ('url' in item && item.url) {
        const image = document.createElement('img');
        image.src = item.url;
        image.alt = '';
        chip.append(image);
      }
      const name = document.createElement('span'),
        size = document.createElement('small');
      name.textContent = name.title = item.name;
      size.textContent = item.size < 1024 ? item.size + ' B' : (item.size / 1024).toFixed(1) + ' KiB';
      chip.append(name, size);
      if ('url' in item) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '×';
        remove.setAttribute('aria-label', item.name + ' を取り外す');
        remove.onclick = () => {
          if (this.busy) return;
          if (item.url) URL.revokeObjectURL(item.url);
          this.items.splice(this.items.indexOf(item), 1);
          $('fileError').textContent = '';
          this.render();
          this.change();
          $('attach').focus();
        };
        chip.append(remove);
      }
      list.append(chip);
    }
    $('fileHint').textContent = history
      ? '添付の記録です。再実行する場合はファイルを指定し直してください。'
      : this.items.length
        ? '実モデルでは設計担当に全資料を渡します。原文を扱う執筆担当にも全資料を、画面担当には画像を渡します。機密情報は添付しないでください。'
        : '';
  }
}
