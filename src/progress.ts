function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

function cleanName(name: string): string {
  return name.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

export interface FileProgress {
  name: string;
  bytes: number;
  total?: number;
}

export function formatProgress(name: string, bytes: number, total?: number): string {
  return formatBar(bytes, total) + "  " + cleanName(name);
}

function formatBar(bytes: number, total?: number): string {
  if (!total || bytes > total) return size(bytes);

  const percent = Math.floor((bytes * 100) / total);
  const filled = Math.floor(percent / 5);
  const bar = "#".repeat(filled) + "-".repeat(20 - filled);
  return `[${bar}] ${percent}%  ${size(bytes)} / ${size(total)}`;
}

export class CourseProgress {
  private completed: string[] = [];
  private current = "";

  update(file: FileProgress | null): void {
    this.current = "";
    if (!file) return;
    const { name, bytes, total } = file;
    const block = "    " + cleanName(name) + "\n    " + formatBar(bytes, total);
    // The client reports equality only after committing the file.
    if (bytes === total) this.completed.push(block);
    else this.current = block;
  }

  render(title: string, final = false): string {
    const rows = final ? this.completed : this.completed.slice(this.current ? -2 : -3);
    return [title, ...rows, final ? "" : this.current].filter(Boolean).join("\n");
  }
}
